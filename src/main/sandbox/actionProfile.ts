import { createHash } from 'crypto'
import {
  DESTRUCTIVE_COMMAND_VERBS,
  type ActionBasis,
  type ActionEffect,
  type ActionProfile
} from '../../shared/types'

/**
 * 动作画像的**纯计算部分**（无 electron / 无 fs 依赖，便于单测）。
 *
 * <p>本模块只回答两个问题：「这条命令的首词是什么」「它是不是不可逆」。
 * 路径维度不在这里算 —— 那需要真实 fs 解析（realpath / 相对展开），
 * 由 fileHandlers 里的 `describeActionForCommand` 复用现成的扫描器完成。</p>
 *
 * <p><b>不可逆判定只是呈现用的启发式</b>，不是拦截依据。它的用途是让审批卡
 * 能对 `rm -rf D:\x` 报红、对 `dir` 不报红 —— 现在的做法是「工具名在
 * DANGEROUS_TOOLS 里就报红」，于是每一条 run_command 都红，徽章等于没有。</p>
 */

/** 提取命令首词：去路径前缀、去 `.exe`、统一小写。 */
export function commandVerbOf(command: string): string | null {
  if (typeof command !== 'string') return null
  const trimmed = command.trim()
  if (!trimmed) return null

  // 首段可能被引号包着（`"C:\Program Files\x\tool.exe" arg`）：先按引号截取，
  // 否则按空白切会把带空格的路径切碎，首词变成 `program`。
  let first: string
  const quote = trimmed[0]
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1)
    first = end > 1 ? trimmed.slice(1, end) : trimmed.slice(1).split(/\s+/)[0]
  } else {
    first = trimmed.split(/\s+/)[0]
  }

  const slash = Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\'))
  if (slash >= 0) first = first.slice(slash + 1)
  if (first.toLowerCase().endsWith('.exe')) first = first.slice(0, -4)
  const verb = first.replace(/^["']|["']$/g, '').toLowerCase()
  return verb || null
}

/**
 * 会覆盖/外发/删除的参数模式。
 *
 * 逐个列出来而不是用「含 -f 就算危险」：`git log -f` 与 `git push -f` 差得远，
 * 粗判会让徽章重新变成噪声，那就白做了。
 */
const IRREVERSIBLE_PATTERNS: readonly { re: RegExp; why: string }[] = [
  // 输出重定向覆盖（`cmd > file`、`cmd >file`）：不区分 `>>`（追加也是写）。
  // 排除 `2>&1` / `>&2` 这类句柄复制 —— 它们不落盘。
  { re: /(^|[^0-9&])>{1,2}\s*(?!&)\S/, why: '输出重定向到文件' },
  // git push / npm publish / pip uninstall 这类对外或卸载动作。
  { re: /\bgit\s+push\b/i, why: '推送到远端' },
  { re: /\bgit\s+reset\s+--hard\b/i, why: '丢弃本地改动' },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, why: '删除未跟踪文件' },
  { re: /\bnpm\s+(publish|unpublish)\b/i, why: '发布/撤包' },
  { re: /\bpip\s+uninstall\b/i, why: '卸载包' },
  { re: /\b(rm|del|erase|rd|rmdir|remove-item)\b\s+[^|]*\s(-{1,2}[a-z]*[rf]|\/s|\/q)/i, why: '删除且带静默/递归开关' },
  { re: /\bdrop\s+(table|database)\b/i, why: '删除数据库对象' },
  { re: /\btruncate\s+table\b/i, why: '清空表' }
]

/** 首词本身就在破坏性黑名单里（`del` / `format` / `shutdown`…）。 */
function verbIsDestructive(verb: string | null): boolean {
  return verb !== null && DESTRUCTIVE_COMMAND_VERBS.includes(verb)
}

/**
 * 判定一次命令是否包含不可逆动作。
 *
 * <p>返回 true 只影响**卡面呈现**（红色徽章 + 措辞），不改变任何准入结论。</p>
 */
export function isIrreversibleCommand(command: string, verb?: string | null): boolean {
  if (typeof command !== 'string' || !command.trim()) return false
  if (verbIsDestructive(verb === undefined ? commandVerbOf(command) : verb)) return true
  return IRREVERSIBLE_PATTERNS.some((p) => p.re.test(command))
}

/** 不可逆的具体原因（用于卡面文案）；不可逆但没匹配到具体模式时给一句兜底。 */
export function irreversibleReasonOf(command: string): string | null {
  if (typeof command !== 'string' || !command.trim()) return null
  const hit = IRREVERSIBLE_PATTERNS.find((p) => p.re.test(command))
  if (hit) return hit.why
  const verb = commandVerbOf(command)
  if (verbIsDestructive(verb)) return '删除 / 破坏性系统命令'
  return null
}

/**
 * 动作的绑定键：`sha256(tool + \0 + cwd + \0 + command)`。
 *
 * <p>用分隔符而不是直接拼接，避免 `("ab","c")` 与 `("a","bc")` 撞成同一个键。
 * cwd 参与是为了区分「同一条命令在不同目录下执行」—— 那会影响相对路径的落点。</p>
 */
export function actionKeyOf(tool: string, command: string, cwd: string): string {
  return createHash('sha256')
    .update(`${tool}\u0000${cwd}\u0000${command}`)
    .digest('hex')
    .slice(0, 32)
}

/** 画像的稳定摘要，供日志与诊断使用（不含命令正文，避免日志泄漏用户路径）。 */
export function profileDigest(profile: ActionProfile): string {
  return `${profile.tool}/${profile.verb ?? '-'}/${profile.targets.length}/${profile.irreversible ? 'irr' : 'ok'}`
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP 工具的通用风险分类
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 写类子工具名字特征：**禁止**列入只读直出（防绕过审批）。
 * McpManager 与本模块共用这一份，避免两处正则各自演化。
 */
export const WRITE_NAME_PATTERN =
  /^(write|edit|replace|delete|create|move|rename|remove|patch|apply|drop|send|exec|run|kill|stop|set|update|push|publish)/i

/** 名字里带"破坏性动词"的（`delete_issue`、`drop-table`）：只用来**升高**风险。 */
const DESTRUCTIVE_NAME_PATTERN =
  /(^|[_\-.])(delete|remove|drop|destroy|truncate|purge|kill|revoke|reset|overwrite|rm)([_\-.]|$)/i

export interface McpAnnotationsInput {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpClassification {
  effect: ActionEffect
  basis: ActionBasis
  /** 是否不可逆。**只在有证据时**为 true（unknown 不算不可逆）。 */
  irreversible: boolean
  /** 会与外部世界交互。默认 true（最坏），只有可信 server 明确说 false 才放宽。 */
  external: boolean
  title?: string
}

/**
 * 把一个 MCP 工具归类成通用的风险画像。
 *
 * <h3>为什么需要"通用"</h3>
 * MCP 的工具有成千上万种，逐个配置不可能跟上。协议自己给了四个提示
 * （readOnly / destructive / idempotent / openWorld），但它们**是 server 自报的**，
 * 规范明确要求"来自不可信 server 的注解不能用于决策"。所以通用做法是两步：
 * 先看信任级别决定信不信注解，再用本地启发式兜底。
 *
 * <h3>决策规则</h3>
 * <ol>
 *   <li><b>已信任 + 声明只读</b> → read（唯一能免问的组合）</li>
 *   <li><b>已信任 + 声明非只读</b> → destructiveHint=false 为 additive，否则 destructive</li>
 *   <li><b>不可信 / 无注解</b> → 注解一律忽略，只看工具名的写类特征：
 *       命中破坏性动词 → destructive；命中写类动词 → additive；都不命中 → **unknown**</li>
 * </ol>
 *
 * <p>注意第 3 条落到 `unknown` 而不是 `destructive`：既没证据又没名字特征时，
 * 准入上仍然按"要问"处理（由审批策略决定），但呈现上不该顶着"不可逆"去吓人 ——
 * 说的是"这个工具没声明自己的行为"。规范默认值取最坏是**准入**的保守，
 * 不是给卡面编一个它不知道的结论。</p>
 */
export function classifyMcpAction(input: {
  tool: string
  annotations?: McpAnnotationsInput
  trusted: boolean
}): McpClassification {
  const { tool, annotations: a, trusted } = input
  const title = a?.title

  // 只有可信 server 的注解才采信；不可信时连 openWorld 都按 true 处理（fail-closed）。
  if (trusted && a) {
    const external = a.openWorldHint !== false
    if (a.readOnlyHint === true) {
      return { effect: 'read', basis: 'annotation', irreversible: false, external, title }
    }
    // readOnlyHint 未声明或为 false：destructiveHint 缺省视为 true（规范如此）。
    const destructive = a.destructiveHint !== false
    return {
      effect: destructive ? 'destructive' : 'additive',
      basis: 'annotation',
      irreversible: destructive,
      external,
      title
    }
  }

  const external = true
  if (DESTRUCTIVE_NAME_PATTERN.test(tool)) {
    return { effect: 'destructive', basis: 'heuristic', irreversible: true, external, title }
  }
  if (WRITE_NAME_PATTERN.test(tool)) {
    return { effect: 'additive', basis: 'heuristic', irreversible: false, external, title }
  }
  return { effect: 'unknown', basis: 'none', irreversible: false, external, title }
}

/** 风险结论的一句话标签（卡面与「我的授权」共用，避免两处文案分叉）。 */
export function effectLabel(effect: ActionEffect, basis: ActionBasis): string {
  switch (effect) {
    case 'read':
      return basis === 'annotation' ? '只读（服务已声明）' : '不修改环境'
    case 'additive':
      return '会新增内容，不覆盖已有内容'
    case 'destructive':
      return '会覆盖或删除，撤不回来'
    case 'unknown':
      return '这个工具没有声明自己的行为，按最坏情况处理'
  }
}
