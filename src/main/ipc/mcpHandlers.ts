import { ipcMain } from 'electron'
import { mcpManager } from '../mcp/McpManager'
import type { McpCallResult, McpStatusInfo, McpToolInfo } from '../../shared/types'

// ---------------------------------------------------------------------------
// IPC channel names (kept in sync with src/preload/index.ts)
// ---------------------------------------------------------------------------

export const MCP_CHANNELS = {
  LIST_TOOLS: 'mcp:list-tools',
  CALL_TOOL: 'mcp:call-tool',
  STATUS: 'mcp:status',
  /** 主进程 → 渲染层：server 全部拉起后广播，渲染层收到后重新 listTools 刷新缓存。 */
  READY: 'mcp:ready'
} as const

/**
 * 注册 MCP 相关 IPC。
 *
 * 生命周期（启动/停止）由 index.ts 负责，这里只暴露「查询」与「执行」两类只读/转发入口。
 * 这样渲染层无需感知子进程细节，只把 MCP 工具当作普通客户端工具使用。
 */
export function registerMcpHandlers(): void {
  ipcMain.handle(MCP_CHANNELS.LIST_TOOLS, (): McpToolInfo[] => mcpManager.listTools())

  ipcMain.handle(MCP_CHANNELS.STATUS, (): McpStatusInfo => mcpManager.statusInfo())

  ipcMain.handle(
    MCP_CHANNELS.CALL_TOOL,
    (
      _event,
      name: string,
      args: Record<string, unknown>,
      conversationId?: number
    ): Promise<McpCallResult> => mcpManager.callTool(name, args ?? {}, conversationId)
  )
}