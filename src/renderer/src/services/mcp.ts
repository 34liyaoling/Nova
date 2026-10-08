import type { McpToolInfo, ToolDefinition } from '@shared/types'

// MCP 工具是「主进程运行期发现」的动态集合：这里缓存一份，供同步的
// workspaceStore.getClientTools() 使用。启动时调用一次 loadMcpTools()；
// server 不可用则缓存为空，工具集自动退回「内置 + 前端固定工具」。

let cachedMcpTools: McpToolInfo[] = []

/** 拉取并缓存 MCP 工具；Electron 外或失败时清空缓存，不抛错（保证启动不被阻断）。 */
export async function loadMcpTools(): Promise<void> {
  try {
    if (!window.nova?.isElectron || !window.nova.mcp) {
      cachedMcpTools = []
      return
    }
    cachedMcpTools = await window.nova.mcp.listTools()
  } catch (e) {
    console.warn('[mcp] 拉取 MCP 工具失败:', e)
    cachedMcpTools = []
  }
}

/** 是否为 MCP 工具：通用通道 `mcp__*` 或只读直出 `mcp_ro__*`。 */
export function isMcpTool(name: string): boolean {
  return name.startsWith('mcp__') || name.startsWith('mcp_ro__')
}

/** 归一化 MCP 的 inputSchema，补齐后端要求的 parameters 形状。 */
function normalizeParameters(
  schema?: Record<string, unknown>
): ToolDefinition['function']['parameters'] {
  const s = schema ?? {}
  const properties = (s.properties as Record<string, unknown>) ?? {}
  const out: ToolDefinition['function']['parameters'] = {
    type: typeof s.type === 'string' ? s.type : 'object',
    properties
  }
  if (Array.isArray(s.required)) out.required = s.required as string[]
  return out
}

/** MCP 工具 → OpenAI function 工具定义（与 CLIENT_TOOLS 同构，供上送后端）。 */
export function getMcpToolDefs(): ToolDefinition[] {
  return cachedMcpTools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description ?? t.name,
      parameters: normalizeParameters(t.parameters)
    }
  }))
}