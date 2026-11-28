import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { isSafeCommandVerb, RULE_IMMUNE_TOOLS } from '../../shared/types'
import {
  decide,
  decisionKey,
  isDecisionAction,
  isDecisionKind,
  isDecisionScope,
  isOpKind,
  normalizeKey,
  upsertDecision,
  type Decision,
  type DecisionAction,
  type DecisionOpKind,
  type DecisionQuery
} from './decide'

/**
 * 沙箱策略 + **授权决策库的唯一状态归属**。
 *
 * <h3>两维，不是一个三档</h3>
 *
 * 旧的 `readonly / standard / full` 把两件互不相干的事塞进了一个变量：
 * <ol>
 *   <li><b>本地能不能改文件</b>（`authorize` 是否拒绝写/命令）—— 只有 readonly 例外；</li>
 *   <li><b>后端要不要逐次审批</b>（`toolRequiresApproval` 是否推审批卡）—— 只有 full 例外。</li>
 * </ol>
 * 所以拆成两个正交字段，三档变成"预设组合"（见 {@link legacyPermissionOf}），
 * 旧 IPC 与旧后端的 `sandboxLevel` 继续可用。
 *
 * <h3>v5：四份记忆合并成一份决策库</h3>
 *
 * 改造前「同不同意」分散在四处，各用各的键（工具名 / 工具+首词 / 目录+类型 /
 * 目标字符串）。用户点了允许之后到底还问不问，没人答得上来，因为每份记忆只
 * 喂饱了自己那一维。v5 起统一为 {@link Decision} 列表 + 单一求值函数
 * {@link decideFor}（`deny` 优先、首个命中生效）：
 *
 * <table>
 *   <tr><th>旧形态</th><th>新形态</th></tr>
 *   <tr><td>grants（目录 + 类型）</td><td>`kind:'path'`，scope=persist</td></tr>
 *   <tr><td>rules（工具 + 命令首词）</td><td>`kind:'command'` / `kind:'tool'`，scope=persist</td></tr>
 *   <tr><td>静态不可校验目标的会话记忆</td><td>`kind:'target'`，scope=session</td></tr>
 * </table>
 *
 * <p>对外的旧 API（`addGrant` / `hasGrant` / `listRules` / `upsertRule`…）全部保留为
 * **适配层**：设置页、`authorize`、规则上行通道都不需要改。这样迁移是"换存储"，
 * 不是"换接口"。</p>
 *
 * <h3>信任模型不变</h3>
 * 本模块只被主进程引用。渲染层能做的仍然只有走 IPC，而"升级到免审批"那条 IPC
 * 依旧要过**原生**确认（见 fileHandlers.handleSetPermission）——app 内确认框的点击
 * 来自渲染层，不能用来给自己提权。
 */

/** 文件访问：只读 / 可写。越界确认归审批强度管（见 {@link ApprovalPolicy}），两维正交。 */
export type FileAccess = 'readonly' | 'write'

/**
 * 工具审批强度。
 * - strict：所有会改变状态的工具都要人工确认（写文件、删文件、跑命令、MCP 调用）
 * - danger-only：只有删除 / 命令 / MCP 要确认（写文件由本地授权把关）
 * - never：完全访问 —— 后端不审批，本地也不再确认越界与「命令无法校验」。
 *   仅 deny 规则（用户显式拒绝的位置）与只读档的写限制仍然生效。
 */
export type ApprovalPolicy = 'strict' | 'danger-only' | 'never'

/** 旧的三档，仅用于兼容旧 IPC 与 `sandboxLevel` 请求字段。 */
export type SandboxPermission = 'readonly' | 'standard' | 'full'

/** 一次越界授权覆盖的操作类型，与 authorize 的 OpKind 一一对应。 */
export type SandboxOpKind = DecisionOpKind

export interface SandboxGrant {
  /** 归一化前的原始路径（界面展示用，保留用户看得懂的大小写）。 */
  root: string
  /** 该路径下已放行的操作类型。 */
  kinds: SandboxOpKind[]
  grantedAt: string
}

/**
 * 自动批准规则：对**后端审批**的细粒度覆盖，deny 优先于 allow。
 *
 * <p>它是 {@link Decision} 的"对外面孔"：上行通道（`SendMessageRequest.ApprovalRule`）
 * 与后端 Java 侧都只认这个形状，所以不随内部存储一起改。只影响"要不要弹审批卡"，
 * 不影响本地 `authorize` —— 后者才是安全边界。这也是为什么规则由客户端保存并
 * 随请求上传是安全的：它只能减少打扰，不能扩大能做的事。</p>
 */
export interface ApprovalRule {
  /** 工具名，支持尾部 `*` 通配（如 `mcp__github__*`）。 */
  tool: string
  action: 'allow' | 'deny'
  /**
   * 仅 `run_command` 使用：命令**首词**（如 `dir`、`git`）。
   * 整个工具级的 allow 对命令等于全面放开，所以必须收窄到前缀。
   * 只接受安全首词（`isValidCommandPrefix`）且不在破坏性动词黑名单里。
   */
  commandPrefix?: string
}

export interface SandboxPolicyStatus {
  fileAccess: FileAccess
  approvalPolicy: ApprovalPolicy
  /** 由两维派生的旧三档，供仍只认 sandboxLevel 的调用方使用。 */
  permission: SandboxPermission
  confirmTimeoutSec: number
  minConfirmTimeoutSec: number
  maxConfirmTimeoutSec: number
  grants: SandboxGrant[]
  rules: ApprovalRule[]
  /** 已信任的 MCP server：只有它们自报的只读注解会被采信。 */
  trustedMcpServers: string[]
}

export const DEFAULT_CONFIRM_TIMEOUT_SEC = 120
export const MIN_CONFIRM_TIMEOUT_SEC = 10
/**
 * 上限刻意**低于**后端审批兜底期限（agent.approval.timeout-seconds，当前 360s）：
 * 审批卡倒计时由前端跑，后端只在前端崩溃/断连时收摊，必须严格大于这里。
 * 两道"等待"差得太远时，用户会先看到 A 超时、再看到 B 卡住，解释成本远大于"少 300 秒自由度"。
 */
export const MAX_CONFIRM_TIMEOUT_SEC = 300

/**
 * 单条规则的工具名长度上限，与后端 `MAX_RULE_PATTERN_LEN` **必须一致**。
 *
 * 不一致的后果是「设置页显示有这条规则、实际到后端被丢弃」——正是用户最怕的那种
 * 假对齐。宁可本地先拒，也别让 UI 说谎。
 */
export const MAX_RULE_TOOL_LEN = 120

/**
 * 策略文件版本。
 * - v1：只有档位（独立文件 sandbox-permission.json）
 * - v2：档位 + 超时 + grants（本模块第一版）
 * - v3：fileAccess + approvalPolicy + 超时 + grants + rules（两维模型）
 * - v4：grants 的键从「工作目录」改成「越界目标所在目录」
 * - v5：grants + rules 合并为统一的 `decisions` 决策库（见文件头）
 * - v6：新增 `trustedMcpServers` —— 决定 MCP server 自报的注解能否被采信
 *
 * v1/v2 都能无损迁移：`readonly → (readonly, danger-only)`、
 * `standard → (write, danger-only)`、`full → (write, never)`。
 */
const POLICY_VERSION = 6

interface PolicyFile {
  version: number
  fileAccess: FileAccess
  approvalPolicy: ApprovalPolicy
  confirmTimeoutSec: number
  /** 决策库（只存 persist 范围的；session 范围的仅存在于内存）。 */
  decisions: Decision[]
  /**
   * 已信任的 MCP server。
   *
   * <p>为什么需要它：MCP 的 `readOnlyHint` 等注解是 **server 自报的**，规范明确要求
   * 把来自不可信 server 的注解当作未声明。没有这份名单，一个恶意 server 只要声称
   * 自己只读，就能让所有工具静默免审 —— 那是一条绕过整个审批的后门。</p>
   *
   * <p>所以名单**默认空**，每一台都要用户在有原生确认的入口里主动点亮。</p>
   */
  trustedMcpServers: string[]
}

const DEFAULT_STATE: PolicyFile = {
  version: POLICY_VERSION,
  fileAccess: 'write',
  approvalPolicy: 'danger-only',
  confirmTimeoutSec: DEFAULT_CONFIRM_TIMEOUT_SEC,
  decisions: [],
  trustedMcpServers: []
}

let state: PolicyFile = { ...DEFAULT_STATE, decisions: [], trustedMcpServers: [] }
/**
 * 会话级决策（`scope:'session'`）。
 *
 * <p>刻意**不落盘**：它们的语义就是"本次运行有效"（静态不可校验目标的确认/拒绝）。
 * 写进文件会让一次走神的点击变成跨重启的长期授权 —— 那正是 v4 之前的毛病。</p>
 */
let sessionDecisions: Decision[] = []
/** 是否已尝试过读盘（读失败也算，避免每次调用都重试 IO）。 */
let loaded = false
/**
 * 上次落盘时的决策条数。
 *
 * <p>用来在日志里暴露「授权被一次性清空」这类事故。实测出现过一次：28 条决策在
 * 用户改了个档位之后变成 0 条，事后只能靠翻备份文件猜时间点。有了这行日志，
 * 下一次同类问题能直接对上"哪次操作、掉了多少条"。</p>
 */
let lastPersistedCount = -1

function policyPath(): string {
  return join(app.getPath('userData'), 'sandbox-policy.json')
}

/** 旧版文件路径，仅用于一次性迁移。 */
function legacyPermissionPath(): string {
  return join(app.getPath('userData'), 'sandbox-permission.json')
}
function legacySettingsPath(): string {
  return join(app.getPath('userData'), 'sandbox-settings.json')
}

/** 路径比较键：解析相对段 + Windows 下忽略大小写。语义见 decide.normalizeKey。 */
export function normalizeRootKey(p: string): string {
  return normalizeKey(p)
}

/** 非法值一律回落默认：配置写坏不该让确认框瞬间超时、把每条命令都判死。 */
export function clampConfirmTimeout(sec: unknown): number {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return DEFAULT_CONFIRM_TIMEOUT_SEC
  return Math.min(MAX_CONFIRM_TIMEOUT_SEC, Math.max(MIN_CONFIRM_TIMEOUT_SEC, Math.round(sec)))
}

function isFileAccess(v: unknown): v is FileAccess {
  return v === 'readonly' || v === 'write'
}

function isApprovalPolicy(v: unknown): v is ApprovalPolicy {
  return v === 'strict' || v === 'danger-only' || v === 'never'
}

function isLegacyPermission(v: unknown): v is SandboxPermission {
  return v === 'readonly' || v === 'standard' || v === 'full'
}

/** 三档 → 两维。旧值/旧请求字段都走这里，只有一处映射逻辑。 */
export function splitLegacyPermission(level: SandboxPermission): {
  fileAccess: FileAccess
  approvalPolicy: ApprovalPolicy
} {
  if (level === 'readonly') return { fileAccess: 'readonly', approvalPolicy: 'danger-only' }
  if (level === 'full') return { fileAccess: 'write', approvalPolicy: 'never' }
  return { fileAccess: 'write', approvalPolicy: 'danger-only' }
}

/**
 * 两维 → 三档。刻意做成**偏宽松**的那一侧：
 * `write + never` 才是 full，`readonly` 只看文件写权限。
 * 这样旧后端拿到的 sandboxLevel 不会比用户实际选择更严格而莫名多弹审批。
 */
export function legacyPermissionOf(
  fileAccess: FileAccess,
  approvalPolicy: ApprovalPolicy
): SandboxPermission {
  if (fileAccess === 'readonly') return 'readonly'
  return approvalPolicy === 'never' ? 'full' : 'standard'
}

/** 首词只允许安全字符：杜绝 `dir & del *` 这类借前缀夹带破坏性后续。 */
export function isValidCommandPrefix(prefix: unknown): prefix is string {
  return typeof prefix === 'string' && /^[a-zA-Z0-9._-]{1,32}$/.test(prefix)
}

// ── 决策清洗与迁移 ──────────────────────────────────────────────────────────

/** MCP server 名合法性：只允许 alnum/`_`/`-`/`.`，避免把任意字符串塞进规则前缀。 */
function isServerName(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(v)
}

function sanitizeServers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return Array.from(new Set(raw.filter(isServerName)))
}

/** 把任意脏数据收敛成合法决策：坏条目丢弃，不让它污染后续判定。 */
function sanitizeDecisions(raw: unknown): Decision[] {
  if (!Array.isArray(raw)) return []
  let out: Decision[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<Decision>
    if (!isDecisionKind(rec.kind)) continue
    if (!isDecisionAction(rec.action)) continue
    if (!isDecisionScope(rec.scope)) continue
    // session 范围的决策不该出现在文件里；读到了也按"没写过"处理。
    if (rec.scope !== 'persist') continue

    const next: Decision = {
      id: '',
      kind: rec.kind,
      action: rec.action,
      scope: 'persist',
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
      note: typeof rec.note === 'string' ? rec.note : undefined
    }

    if (rec.kind === 'tool' || rec.kind === 'command') {
      if (typeof rec.tool !== 'string' || !rec.tool.trim()) continue
      const tool = rec.tool.trim()
      if (tool.length > MAX_RULE_TOOL_LEN) continue
      if (rec.kind === 'command') {
        // 前缀规则的合法性只看首词：`kind:'command'` 本身就是"收窄到首词"的授权，
        // **不能**套用工具级的免疫检查 —— 那会把 `允许 dir` 误判成"工具级放开命令"
        // 而在重启后静默丢弃（用户会看到规则凭空消失）。
        if (!isValidCommandPrefix(rec.verb) || !isSafeCommandVerb(rec.verb)) continue
        next.tool = 'run_command'
        next.verb = rec.verb
      } else {
        // 工具级 allow 的免疫：与后端 / 界面三处必须一致，否则 UI 会显示一条
        // 后端根本不认的规则（假对齐比没有更糟）。
        if (rec.action === 'allow' && (tool === '*' || RULE_IMMUNE_TOOLS.includes(tool))) continue
        next.tool = tool
      }
    } else if (rec.kind === 'path') {
      if (typeof rec.root !== 'string' || !rec.root.trim()) continue
      const kinds = Array.isArray(rec.kinds) ? Array.from(new Set(rec.kinds.filter(isOpKind))) : []
      if (kinds.length === 0) continue
      next.root = rec.root
      next.kinds = kinds
    } else {
      if (typeof rec.target !== 'string' || !rec.target.trim()) continue
      next.target = rec.target
    }

    next.id = decisionKey(next)
    out = upsertDecision(out, next)
  }
  return out
}

/**
 * v3/v4 的 `rules` → 决策。
 *
 * <p>旧字段 `commandPrefix` 直接映射成 `kind:'command'`；没有前缀的映射成
 * `kind:'tool'`。语义一一对应，不需要用户重新点一遍。</p>
 */
function decisionsFromLegacyRules(raw: unknown): Decision[] {
  if (!Array.isArray(raw)) return []
  let out: Decision[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { tool?: unknown; action?: unknown; commandPrefix?: unknown }
    if (typeof rec.tool !== 'string' || !rec.tool.trim()) continue
    if (rec.action !== 'allow' && rec.action !== 'deny') continue
    const tool = rec.tool.trim()
    if (tool.length > MAX_RULE_TOOL_LEN) continue

    const prefix =
      typeof rec.commandPrefix === 'string' &&
      isValidCommandPrefix(rec.commandPrefix) &&
      isSafeCommandVerb(rec.commandPrefix)
        ? rec.commandPrefix
        : undefined

    const next: Decision = {
      id: '',
      kind: prefix ? 'command' : 'tool',
      action: rec.action,
      scope: 'persist',
      createdAt: new Date().toISOString(),
      tool: prefix ? 'run_command' : tool,
      verb: prefix,
      note: '由旧版规则迁移'
    }
    if (next.action === 'allow' && next.kind === 'tool') {
      if (next.tool === '*' || RULE_IMMUNE_TOOLS.includes(next.tool!)) continue
    }
    next.id = decisionKey(next)
    out = upsertDecision(out, next)
  }
  return out
}

/** v4（及更早，键语义一致时）的 `grants` → `kind:'path'` 决策。 */
function decisionsFromLegacyGrants(raw: unknown): Decision[] {
  if (!Array.isArray(raw)) return []
  let out: Decision[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { root?: unknown; kinds?: unknown; grantedAt?: unknown }
    if (typeof rec.root !== 'string' || !rec.root.trim()) continue
    const kinds = Array.isArray(rec.kinds) ? Array.from(new Set(rec.kinds.filter(isOpKind))) : []
    if (kinds.length === 0) continue
    const next: Decision = {
      id: '',
      kind: 'path',
      action: 'allow',
      scope: 'persist',
      createdAt: typeof rec.grantedAt === 'string' ? rec.grantedAt : new Date().toISOString(),
      root: rec.root,
      kinds,
      note: '由旧版越界授权迁移'
    }
    next.id = decisionKey(next)
    out = upsertDecision(out, next)
  }
  return out
}

/**
 * 升级落盘前留一份旧文件副本。
 *
 * <p>v4 → v5 是把 `grants` / `rules` 改写成 `decisions` 的一次性迁移，旧字段随之消失。
 * 用户若回滚到旧版本，旧代码读 `parsed.grants` 得到 undefined → 全部授权被当成"没有"，
 * 表现就是「升级一次、历史授权全丢」。副本让回滚这条路仍然可走（旧版本忽略这个文件名）。</p>
 *
 * <p>只写一次：已存在就不覆盖，否则多次启动会不断用旧副本覆盖新副本。</p>
 */
function backupBeforeUpgrade(fromVersion: number): void {
  try {
    const src = policyPath()
    if (!existsSync(src)) return
    const dst = `${src}.v${fromVersion}.bak`
    if (existsSync(dst)) return
    writeFileSync(dst, readFileSync(src))
  } catch (e) {
    console.warn('[sandbox] 升级前备份旧策略文件失败（不影响迁移本身）:', e)
  }
}

/**
 * 读盘（幂等）。顺序：v5 文件 → 迁移旧文件 → 默认值。
 *
 * 迁移是**一次性**的：读成功后把旧文件改名成 `.bak`，这样用户回滚旧版本时
 * 旧数据还在，而新版本不会每次启动都重新覆盖用户后来改过的设置。
 */
export function loadSandboxPolicy(): void {
  if (loaded) return
  loaded = true
  try {
    if (existsSync(policyPath())) {
      const parsed = JSON.parse(readFileSync(policyPath(), 'utf-8')) as Partial<PolicyFile> & {
        permission?: unknown
        grants?: unknown
        rules?: unknown
      }
      const version = typeof parsed?.version === 'number' ? parsed.version : 0
      // v2 文件带 permission 而不带两维字段：就地按三档映射升级。
      const fromLegacy = isLegacyPermission(parsed?.permission)
        ? splitLegacyPermission(parsed.permission)
        : null

      let decisions: Decision[]
      if (version >= 5) {
        decisions = sanitizeDecisions(parsed?.decisions)
      } else {
        // v3 的 grants 键是工作目录、v4 起是越界目标所在目录。语义不同，不继承 ——
        // 把"整棵树放行"悄悄读成"某个目录放行"会得到一个用户从没同意过的授权。
        // 代价只是重新点一次允许，比静默扩大权限便宜得多。
        const grants = version >= 4 ? decisionsFromLegacyGrants(parsed?.grants) : []
        // rules 从 v3 起才有，且语义没变过，可以继承。
        const rules = version >= 3 ? decisionsFromLegacyRules(parsed?.rules) : []
        decisions = [...grants, ...rules]
      }

      state = {
        version: POLICY_VERSION,
        fileAccess: isFileAccess(parsed?.fileAccess)
          ? parsed.fileAccess
          : (fromLegacy?.fileAccess ?? DEFAULT_STATE.fileAccess),
        approvalPolicy: isApprovalPolicy(parsed?.approvalPolicy)
          ? parsed.approvalPolicy
          : (fromLegacy?.approvalPolicy ?? DEFAULT_STATE.approvalPolicy),
        confirmTimeoutSec: clampConfirmTimeout(parsed?.confirmTimeoutSec),
        decisions,
        trustedMcpServers: version >= 6 ? sanitizeServers(parsed?.trustedMcpServers) : []
      }
      console.log(
        `[sandbox] 载入策略 version=${version}→${POLICY_VERSION} 决策=${decisions.length} 信任=${state.trustedMcpServers.length}`
      )
      // 升级后立刻落盘，避免每次启动都重新推导。落盘前先留一份旧副本：
      // 回滚到旧版本时它还能读到自己的 grants / rules。
      if (version !== POLICY_VERSION) {
        backupBeforeUpgrade(version)
        persist()
      }
      return
    }
    migrateLegacyFiles()
  } catch (e) {
    console.warn('[sandbox] 策略读取失败，沿用默认值:', e)
    state = { ...DEFAULT_STATE, decisions: [], trustedMcpServers: [] }
  }
}

/** 只有 v1（两个老文件）需要走这里。 */
function migrateLegacyFiles(): void {
  let permission: SandboxPermission = 'standard'
  let confirmTimeoutSec = DEFAULT_CONFIRM_TIMEOUT_SEC
  let migrated = false
  try {
    if (existsSync(legacyPermissionPath())) {
      const old = JSON.parse(readFileSync(legacyPermissionPath(), 'utf-8')) as {
        permission?: unknown
      }
      if (isLegacyPermission(old?.permission)) permission = old.permission
      migrated = true
    }
  } catch (e) {
    console.warn('[sandbox] 旧档位文件读取失败，忽略:', e)
  }
  try {
    if (existsSync(legacySettingsPath())) {
      const old = JSON.parse(readFileSync(legacySettingsPath(), 'utf-8')) as {
        confirmTimeoutSec?: unknown
      }
      confirmTimeoutSec = clampConfirmTimeout(old?.confirmTimeoutSec)
      migrated = true
    }
  } catch (e) {
    console.warn('[sandbox] 旧超时文件读取失败，忽略:', e)
  }

  const split = splitLegacyPermission(permission)
  state = {
    version: POLICY_VERSION,
    fileAccess: split.fileAccess,
    approvalPolicy: split.approvalPolicy,
    confirmTimeoutSec,
    decisions: [],
    trustedMcpServers: []
  }
  if (!migrated) return
  persist()
  for (const p of [legacyPermissionPath(), legacySettingsPath()]) {
    try {
      if (existsSync(p)) renameSync(p, `${p}.bak`)
    } catch {
      /* 改名失败不影响新文件已写好 */
    }
  }
}

/** 原子写：同卷 tmp + rename。失败只告警，绝不阻塞工具执行。 */
function persist(): void {
  try {
    const target = policyPath()
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.tmp`
    const payload: PolicyFile = {
      version: POLICY_VERSION,
      fileAccess: state.fileAccess,
      approvalPolicy: state.approvalPolicy,
      confirmTimeoutSec: state.confirmTimeoutSec,
      // 只写 persist：session 决策的内存态不该被冻到磁盘上变成长期授权。
      decisions: state.decisions.filter((d) => d.scope === 'persist'),
      trustedMcpServers: [...state.trustedMcpServers]
    }
    writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8')
    renameSync(tmp, target)
    // 条数变化就打一行：非零 → 零是最需要被看见的那种（授权被清空）。
    if (lastPersistedCount >= 0 && lastPersistedCount !== payload.decisions.length) {
      console.warn(
        `[sandbox] 决策数变化 ${lastPersistedCount} → ${payload.decisions.length}` +
          (payload.decisions.length === 0 ? '（全部授权被清空）' : '')
      )
    }
    lastPersistedCount = payload.decisions.length
  } catch (e) {
    console.warn('[sandbox] 策略落盘失败（不影响本次运行）:', e)
  }
}

// ── 决策库读写 ──────────────────────────────────────────────────────────────

function allDecisions(): Decision[] {
  loadSandboxPolicy()
  return [...state.decisions, ...sessionDecisions]
}

/**
 * 唯一求值入口：`deny` / `allow` / `null`（未覆盖）。
 *
 * <p>调用方拿到 null 时按各自的默认处理 —— 本地 `authorize` 的默认是"越界就问"，
 * 后端审批的默认来自 `approvalPolicy`。引擎本身刻意不掺默认值，
 * 否则两处默认会被这一个函数悄悄统一成同一个，而那并不是需求。</p>
 */
export function decideFor(query: DecisionQuery): DecisionAction | null {
  return decide(allDecisions(), query)
}

/** 诊断 / 「我的授权」面板（P2）用：一次看到全部生效决策，含来源范围。 */
export function listDecisions(): Decision[] {
  return allDecisions().map((d) => ({ ...d, kinds: d.kinds ? [...d.kinds] : undefined }))
}

/**
 * 按 id 撤销一条决策 —— 「我的授权」面板每行一个撤销按钮的统一入口。
 *
 * <p>为什么不复用 `revokeGrant` / `removeRule`：它们是**按来源**分的（目录 / 规则），
 * 而会话级目标决策原本连撤销入口都没有。面板上用户看到的是一张平铺的表，
 * 却要为同一排按钮准备三种调用方式，这正是"四份记忆"时代留下的形状。
 * 一个 id 一个动作，撤销这件事才算收敛。</p>
 *
 * @returns 是否真的删掉了（false = id 不存在，或已被别的入口撤销）
 */
export function removeDecision(id: string): boolean {
  loadSandboxPolicy()
  if (typeof id !== 'string' || !id) return false

  const beforePersist = state.decisions.length
  state.decisions = state.decisions.filter((d) => d.id !== id)
  if (state.decisions.length !== beforePersist) {
    persist()
    return true
  }

  const beforeSession = sessionDecisions.length
  sessionDecisions = sessionDecisions.filter((d) => d.id !== id)
  return sessionDecisions.length !== beforeSession
}

function persistDecision(incoming: Decision): void {
  loadSandboxPolicy()
  state.decisions = upsertDecision(state.decisions, incoming)
  persist()
}

// ── 两维读写 ────────────────────────────────────────────────────────────────

export function getFileAccess(): FileAccess {
  loadSandboxPolicy()
  return state.fileAccess
}

export function getApprovalPolicy(): ApprovalPolicy {
  loadSandboxPolicy()
  return state.approvalPolicy
}

export function getLegacyPermission(): SandboxPermission {
  loadSandboxPolicy()
  return legacyPermissionOf(state.fileAccess, state.approvalPolicy)
}

/**
 * 设置两维。**收紧文件访问时清空越界授权**：从可写切到只读，之前为写操作
 * 放行的目录授权不再有意义。审批强度变化不清授权 —— 它不管本地文件访问。
 */
export function setMode(patch: {
  fileAccess?: FileAccess
  approvalPolicy?: ApprovalPolicy
}): SandboxPolicyStatus {
  loadSandboxPolicy()
  let changed = false
  if (patch.fileAccess && patch.fileAccess !== state.fileAccess) {
    state.fileAccess = patch.fileAccess
    if (state.fileAccess === 'readonly') {
      state.decisions = state.decisions.filter((d) => d.kind !== 'path')
    }
    changed = true
  }
  if (patch.approvalPolicy && patch.approvalPolicy !== state.approvalPolicy) {
    state.approvalPolicy = patch.approvalPolicy
    changed = true
  }
  // 无变化不写盘：设置页每次点击都会走这里，连点几个选项就不该产生多次同步 IO。
  if (changed) persist()
  return getStatus()
}

/** 旧三档入口（保留给旧 IPC / 热重载）：等价于一次设置两维。 */
export function setLegacyPermission(level: SandboxPermission): SandboxPolicyStatus {
  const split = splitLegacyPermission(level)
  return setMode(split)
}

// ── 确认框超时 ──────────────────────────────────────────────────────────────

export function getConfirmTimeoutSec(): number {
  loadSandboxPolicy()
  return state.confirmTimeoutSec
}

export function setConfirmTimeoutSec(sec: unknown): number {
  loadSandboxPolicy()
  const next = clampConfirmTimeout(sec)
  if (next !== state.confirmTimeoutSec) {
    state.confirmTimeoutSec = next
    persist()
  }
  return state.confirmTimeoutSec
}

// ── 越界授权（`kind:'path'` 适配层） ────────────────────────────────────────

/** 当前是否已对 `root` 放行 `kind` 类操作。 */
export function hasGrant(root: string, kind: SandboxOpKind): boolean {
  return decideFor({ path: { root, kind } }) === 'allow'
}

/**
 * 记录一次授权。同 root 已存在时**取并集**（不覆盖）：用户先后分别允许读写，
 * 两次都该被记住，而不是后者把前者顶掉（由 `mergeDecision` 保证）。
 */
export function addGrant(root: string, kinds: SandboxOpKind[]): SandboxGrant[] {
  const clean = Array.from(new Set(kinds.filter(isOpKind)))
  if (clean.length === 0) return listGrants()
  const next: Decision = {
    id: '',
    kind: 'path',
    action: 'allow',
    scope: 'persist',
    createdAt: new Date().toISOString(),
    root,
    kinds: clean
  }
  next.id = decisionKey(next)
  persistDecision(next)
  return listGrants()
}

/** 撤销授权：不给 kinds 时撤销该 root 的全部类型。 */
export function revokeGrant(root: string, kinds?: SandboxOpKind[]): SandboxGrant[] {
  loadSandboxPolicy()
  const key = normalizeKey(root)
  const target = state.decisions.find(
    (d) => d.kind === 'path' && d.action === 'allow' && normalizeKey(d.root ?? '') === key
  )
  if (!target) return listGrants()

  if (!kinds || kinds.length === 0) {
    state.decisions = state.decisions.filter((d) => d.id !== target.id)
  } else {
    const left = (target.kinds ?? []).filter((k) => !kinds.includes(k))
    if (left.length === 0) {
      state.decisions = state.decisions.filter((d) => d.id !== target.id)
    } else {
      state.decisions = state.decisions.map((d) => (d.id === target.id ? { ...d, kinds: left } : d))
    }
  }
  persist()
  return listGrants()
}

export function revokeAllGrants(): SandboxGrant[] {
  loadSandboxPolicy()
  const next = state.decisions.filter((d) => d.kind !== 'path')
  if (next.length !== state.decisions.length) {
    state.decisions = next
    persist()
  }
  return []
}

/** 拷贝返回：调用方（IPC 序列化、渲染层）不该拿到内部可变引用。 */
export function listGrants(): SandboxGrant[] {
  loadSandboxPolicy()
  return state.decisions
    .filter((d) => d.kind === 'path' && d.action === 'allow' && d.root)
    .map((d) => ({
      root: d.root as string,
      kinds: [...(d.kinds ?? [])],
      grantedAt: d.createdAt
    }))
}

// ── 自动批准规则（`kind:'tool'` / `kind:'command'` 适配层） ─────────────────

export { RULE_IMMUNE_TOOLS }

/** 工具的决策身份：与旧 ruleKey 一一对应，保证"同名规则只留一条"。 */
function ruleDecisionId(tool: string, commandPrefix: string | undefined, action: 'allow' | 'deny'): string {
  return commandPrefix
    ? decisionKey({ kind: 'command', action, verb: commandPrefix })
    : decisionKey({ kind: 'tool', action, tool })
}

/**
 * 新增/覆盖一条自动批准规则。
 *
 * <p>校验全部保留在原位（长度上限、免疫工具、首词黑名单）：这些是与后端
 * `RULE_IMMUNE_TOOLS` / `MAX_RULE_PATTERN_LEN` 对齐的硬约定，换了存储也不能松。</p>
 */
export function upsertRule(rule: ApprovalRule): ApprovalRule[] {
  loadSandboxPolicy()
  if (!rule || typeof rule.tool !== 'string') return listRules()
  if (rule.action !== 'allow' && rule.action !== 'deny') return listRules()
  const tool = rule.tool.trim()
  if (tool.length === 0 || tool.length > MAX_RULE_TOOL_LEN) return listRules()
  // 前缀规则：只认安全首词，且破坏性首词直接拒绝（宁可不让配，也别配出"允许 del"）。
  const commandPrefix =
    rule.commandPrefix &&
    isValidCommandPrefix(rule.commandPrefix) &&
    isSafeCommandVerb(rule.commandPrefix)
      ? rule.commandPrefix
      : undefined
  // 裸 `*` 的免审批与「命令/删除类工具的**工具级**免审批」在后端都会被忽略。
  // 注意前缀级 allow 是例外（它只放开一个首词）。
  if (rule.action === 'allow' && !commandPrefix) {
    if (tool === '*' || RULE_IMMUNE_TOOLS.includes(tool)) {
      return listRules()
    }
  }

  const next: Decision = {
    id: '',
    kind: commandPrefix ? 'command' : 'tool',
    action: rule.action,
    scope: 'persist',
    createdAt: new Date().toISOString(),
    tool: commandPrefix ? 'run_command' : tool,
    verb: commandPrefix
  }
  next.id = ruleDecisionId(next.tool ?? tool, commandPrefix, rule.action)
  persistDecision(next)
  return listRules()
}

export function removeRule(tool: string, commandPrefix?: string): ApprovalRule[] {
  loadSandboxPolicy()
  const id = ruleDecisionId(tool, commandPrefix, 'allow')
  const idDeny = ruleDecisionId(tool, commandPrefix, 'deny')
  const next = state.decisions.filter((d) => d.id !== id && d.id !== idDeny)
  if (next.length !== state.decisions.length) {
    state.decisions = next
    persist()
  }
  return listRules()
}

// 破坏性动词黑名单与判定收口到 shared（`DESTRUCTIVE_COMMAND_VERBS` / `isSafeCommandVerb`）。
// 后端 UnifiedStreamService 里有一份 Java 副本，两处必须同步——改动时记得两边一起改。

export function clearRules(): ApprovalRule[] {
  loadSandboxPolicy()
  const next = state.decisions.filter((d) => d.kind !== 'tool' && d.kind !== 'command')
  if (next.length !== state.decisions.length) {
    state.decisions = next
    persist()
  }
  return []
}

/** 上行给后端的规则表：只取 persist 的 tool/command 决策，形状保持不变。 */
export function listRules(): ApprovalRule[] {
  loadSandboxPolicy()
  return state.decisions
    .filter((d) => (d.kind === 'tool' || d.kind === 'command') && d.scope === 'persist')
    .map((d) =>
      d.kind === 'command'
        ? {
            tool: 'run_command',
            action: d.action,
            ...(d.verb ? { commandPrefix: d.verb } : {})
          }
        : { tool: d.tool as string, action: d.action }
    )
}

/** 规则匹配（尾部 * 通配）。导出纯函数便于单测。保留给仍按 ApprovalRule 判定的调用方。 */
export function matchRule(rules: ApprovalRule[], toolName: string): ApprovalRule | null {
  if (!toolName) return null
  const hit = rules.find((r) =>
    r.tool.endsWith('*') ? toolName.startsWith(r.tool.slice(0, -1)) : toolName === r.tool
  )
  return hit ?? null
}

// ── 会话级决策（`kind:'target'` 适配层） ────────────────────────────────────

/**
 * 记录一次「静态不可校验目标」的确认 / 拒绝。
 *
 * <p>这类目标（`%USERPROFILE%\x`、内联脚本里的绝对路径）不是「确知越界」，
 * 而是「推不出来」——授权不该被放大成整棵树，所以它们**不写成 path 决策**，
 * 只按 token 记一条 session 决策，切档位或进程退出即消失。</p>
 */
export function addTargetDecision(target: string, action: DecisionAction): void {
  loadSandboxPolicy()
  const next: Decision = {
    id: '',
    kind: 'target',
    action,
    scope: 'session',
    createdAt: new Date().toISOString(),
    target
  }
  next.id = decisionKey(next)
  // 同目标的旧决定要先摘掉：这次拒绝不能留着上次的"已确认"，反之亦然。
  sessionDecisions = sessionDecisions.filter(
    (d) => !(d.kind === 'target' && d.target === target)
  )
  sessionDecisions = upsertDecision(sessionDecisions, next)
}

/** 查一个目标在本会话的既有决定。 */
export function targetDecisionOf(target: string): DecisionAction | null {
  return decideFor({ target })
}

/** 清空全部会话级决策（切档位 / 换根 / 设置变更时调用）。 */
export function clearSessionDecisions(): void {
  sessionDecisions = []
}

// ── MCP 服务器信任级别 ──────────────────────────────────────────────────────

/**
 * 信任驱动的「只读工具免问」规则所用的标记。
 *
 * <p>用 note 而不是另建一张表，是为了让这些规则在「我的授权」里和用户手动加的规则
 * 长得一样、撤销方式也一样；同时让 {@link removeDecisionsByNote} 能在取消信任时
 * 精确回收**我们生成的**那些，不碰用户自己加的。</p>
 */
export const MCP_TRUST_NOTE = 'MCP 服务已信任：只读工具免问'

export function isMcpServerTrusted(server: string): boolean {
  loadSandboxPolicy()
  return state.trustedMcpServers.includes(server)
}

export function listTrustedMcpServers(): string[] {
  loadSandboxPolicy()
  return [...state.trustedMcpServers]
}

/**
 * 设置某台 MCP server 的信任级别。
 *
 * <p>**调用方必须先做原生确认**（这是放宽方向）：采信 server 自报的注解意味着
 * 「它说自己只读，我们就信」。渲染层若能直接调到这里，等于给它一条免审通道。
 * 本函数只负责落盘，不做权限判断 —— 与 `setMode` 同样的分工。</p>
 *
 * @returns 是否真的发生了变化
 */
export function setMcpServerTrusted(server: string, trusted: boolean): boolean {
  loadSandboxPolicy()
  if (!isServerName(server)) return false
  const has = state.trustedMcpServers.includes(server)
  if (trusted === has) return false
  state.trustedMcpServers = trusted
    ? [...state.trustedMcpServers, server]
    : state.trustedMcpServers.filter((s) => s !== server)
  persist()
  return true
}

/** 按标记回收决策（取消信任时清掉我们自动生成的免问规则）。 */
export function removeDecisionsByNote(note: string, toolPrefix?: string): number {
  loadSandboxPolicy()
  const before = state.decisions.length
  state.decisions = state.decisions.filter((d) => {
    if (d.note !== note) return true
    if (toolPrefix && !(d.tool ?? '').startsWith(toolPrefix)) return true
    return false
  })
  const removed = before - state.decisions.length
  if (removed > 0) persist()
  return removed
}

// ── 聚合 ────────────────────────────────────────────────────────────────────

/** 设置页一次拉全，避免多个 IPC 各自读盘拼出不一致的快照。 */
export function getStatus(): SandboxPolicyStatus {
  loadSandboxPolicy()
  return {
    fileAccess: state.fileAccess,
    approvalPolicy: state.approvalPolicy,
    permission: legacyPermissionOf(state.fileAccess, state.approvalPolicy),
    confirmTimeoutSec: state.confirmTimeoutSec,
    minConfirmTimeoutSec: MIN_CONFIRM_TIMEOUT_SEC,
    maxConfirmTimeoutSec: MAX_CONFIRM_TIMEOUT_SEC,
    grants: listGrants(),
    rules: listRules(),
    trustedMcpServers: listTrustedMcpServers()
  }
}

/** 仅供单测/诊断：把内存状态复位到「未读盘」。 */
export function __resetForTests(): void {
  loaded = false
  state = { ...DEFAULT_STATE, decisions: [], trustedMcpServers: [] }
  sessionDecisions = []
}
