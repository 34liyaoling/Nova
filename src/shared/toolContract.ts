import contract from './toolContract.json'

/**
 * 工具契约的类型化封装。
 *
 * <p>唯一事实源是 {@link ./toolContract.json}；本文件只做类型与派生，不新增事实。
 * 界面上的中文名、危险标记、资源池分类都从这里取，避免各处再手写第二份。
 * 改工具清单请改 JSON，并跑 `npm run check:tools` 校验前端实现与后端白名单。</p>
 */

export type ToolOwner = 'client' | 'server'
export type ToolPool = 'local' | 'process' | 'none'
export type ToolRisk = 'low' | 'high'

export interface ToolContractEntry {
  name: string
  owner: ToolOwner
  /** 前端是否有真实执行分支；false 表示后端认识但本产品不实现。 */
  executable: boolean
  label: string
  /** 图标标识，实际组件绑定仍在 NovaIcons（组件无法序列化）。 */
  icon: string
  pool: ToolPool
  risk: ToolRisk
  /** 折叠卡片摘要取哪个参数。 */
  summaryArg?: string
  argLabels?: Record<string, string>
  note?: string
}

export const TOOL_CONTRACT = contract.tools as unknown as ToolContractEntry[]

/** 后端能力分级接受的等价工具名（外部 MCP / 历史叫法），本产品不实现。 */
export const TOOL_ALIASES: readonly string[] = contract.aliases?.names ?? []

/** 前端真正会执行的工具。 */
export const CLIENT_EXECUTABLE_TOOLS = TOOL_CONTRACT.filter(
  (t) => t.owner === 'client' && t.executable
)

function buildLabels(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const t of TOOL_CONTRACT) out[t.name] = t.label
  return out
}

/** 工具名 → 中文名，卡片与审批卡共用。 */
export const TOOL_LABELS: Record<string, string> = buildLabels()

/** 仅影响视觉的危险标记（审批口径由后端 approvalPolicy 决定）。 */
export const DANGEROUS_TOOL_NAMES: string[] = CLIENT_EXECUTABLE_TOOLS.filter(
  (t) => t.risk === 'high'
).map((t) => t.name)

/** 不拉起子进程、只按会话限流的本机工具。 */
export const LOCAL_TOOL_NAMES: string[] = CLIENT_EXECUTABLE_TOOLS.filter(
  (t) => t.pool === 'local'
).map((t) => t.name)

/** 按工具名取参数中文标签；缺省返回原 key。 */
export function argLabelOf(toolName: string | undefined, key: string): string {
  if (!toolName) return key
  const entry = TOOL_CONTRACT.find((t) => t.name === toolName)
  return entry?.argLabels?.[key] ?? key
}
