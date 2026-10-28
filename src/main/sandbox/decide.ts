import { resolve } from 'path'
import type {
  Decision,
  DecisionAction,
  DecisionKind,
  DecisionOpKind,
  DecisionQuery,
  DecisionScope
} from '../../shared/types'

/**
 * 授权决策库的**纯引擎**（无 electron / 无 fs，可直接单测）。
 *
 * <h3>为什么要有它</h3>
 * 改造前「同不同意」这件事散在四个地方，各用各的键：
 * <ol>
 *   <li>后端本轮记忆 —— 键是<b>工具名</b>；</li>
 *   <li>自动批准规则 —— 键是<b>工具 + 命令首词</b>；</li>
 *   <li>越界授权 grants —— 键是<b>目录 + 操作类型</b>；</li>
 *   <li>静态不可校验目标的会话记忆 —— 键是<b>目标字符串</b>。</li>
 * </ol>
 * 于是「同意一次之后到底还问不问」没人答得上来。这里把它们收敛成一种数据结构
 * （{@link Decision}）+ 一个求值函数（{@link decide}），调用方不再各判各的。
 *
 * <h3>求值顺序</h3>
 * `deny` 先于 `allow`，同类内**首个命中生效** —— 与 Claude Code / Cursor 的
 * `deny > ask > allow` 一致。没有「ask 规则」是因为默认动作本来就是问
 * （由审批策略决定），规则只需要表达「必须问」和「不必问」两种偏离。
 *
 * <h3>类型定义在哪</h3>
 * 决策类型定义在 `shared/types.ts`：设置页要按它渲染「我的授权」，而渲染层不该
 * import 主进程模块。这里只做 type-only 转出，运行时依赖仍然只有 `path`。
 */

export type { Decision, DecisionAction, DecisionKind, DecisionOpKind, DecisionQuery, DecisionScope }

/** 路径比较键：解析相对段 + Windows 下忽略大小写（`D:\Foo` 与 `d:\foo` 必须等价）。 */
export function normalizeKey(p: string): string {
  let resolved: string
  try {
    resolved = resolve(p)
  } catch {
    resolved = p
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 决策身份：同类同特征视为同一条，upsert 时覆盖（path 例外，见 mergeDecision）。 */
export function decisionKey(d: {
  kind: DecisionKind
  action: DecisionAction
  tool?: string
  verb?: string
  root?: string
  target?: string
}): string {
  switch (d.kind) {
    case 'tool':
      return `tool|${d.tool ?? ''}|${d.action}`
    case 'command':
      return `command|${d.verb ?? ''}|${d.action}`
    case 'path':
      return `path|${normalizeKey(d.root ?? '')}|${d.action}`
    case 'target':
      return `target|${d.target ?? ''}|${d.action}`
  }
}

/** 工具名匹配：尾部 `*` 通配（`mcp__github__*`），否则全等。 */
function toolMatches(pattern: string | undefined, tool: string | undefined): boolean {
  if (!pattern || !tool) return false
  if (pattern.endsWith('*')) return tool.startsWith(pattern.slice(0, -1))
  return tool === pattern
}

function matches(d: Decision, q: DecisionQuery): boolean {
  switch (d.kind) {
    case 'tool':
      return toolMatches(d.tool, q.tool)
    case 'command':
      // 首词只对 run_command 有意义：别的工具没有"命令"这个特征。
      return q.tool === 'run_command' && Boolean(q.verb) && d.verb === q.verb
    case 'path':
      return (
        Boolean(q.path) &&
        normalizeKey(d.root ?? '') === normalizeKey(q.path!.root) &&
        Array.isArray(d.kinds) &&
        d.kinds.includes(q.path!.kind)
      )
    case 'target':
      return Boolean(q.target) && d.target === q.target
  }
}

/**
 * 求值：返回 `deny` / `allow` / `null`（规则未覆盖，交回默认策略）。
 *
 * <p>顺序固定「先扫一遍 deny、再扫一遍 allow」而不是按数组顺序单遍扫描 —— 后者
 * 会让「规则插入顺序」变成安全结论的隐藏变量。deny 永远优先是这里唯一的硬约定。</p>
 */
export function decide(decisions: readonly Decision[], q: DecisionQuery): DecisionAction | null {
  for (const d of decisions) {
    if (d.action === 'deny' && matches(d, q)) return 'deny'
  }
  for (const d of decisions) {
    if (d.action === 'allow' && matches(d, q)) return 'allow'
  }
  return null
}

/**
 * 合并同身份决策。
 *
 * <p>只有 `path` 需要合并语义：用户先后批准过「读」和「写」，两次都该被记住，
 * 后者不能把前者顶掉。其余类型"最近一次覆盖"是对的。</p>
 */
export function mergeDecision(existing: Decision, incoming: Decision): Decision {
  if (existing.kind === 'path' && incoming.kind === 'path') {
    const kinds = Array.from(new Set([...(existing.kinds ?? []), ...(incoming.kinds ?? [])]))
    const clean = kinds.filter(isOpKind)
    return { ...existing, kinds: clean, createdAt: incoming.createdAt, note: incoming.note ?? existing.note }
  }
  return incoming
}

export function isOpKind(v: unknown): v is DecisionOpKind {
  return v === 'read' || v === 'write' || v === 'command'
}

export function isDecisionKind(v: unknown): v is DecisionKind {
  return v === 'tool' || v === 'command' || v === 'path' || v === 'target'
}

export function isDecisionAction(v: unknown): v is DecisionAction {
  return v === 'allow' || v === 'deny'
}

export function isDecisionScope(v: unknown): v is DecisionScope {
  return v === 'session' || v === 'persist'
}

/** 往列表里 upsert 一条决策：命中同身份则合并，否则追加。返回新数组（不原地改）。 */
export function upsertDecision(decisions: readonly Decision[], incoming: Decision): Decision[] {
  const idx = decisions.findIndex((d) => d.id === incoming.id)
  if (idx < 0) return [...decisions, incoming]
  const next = decisions.slice()
  next[idx] = mergeDecision(decisions[idx], incoming)
  return next
}
