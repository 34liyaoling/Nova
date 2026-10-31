import { ipcMain } from 'electron'
import { mcpManager } from '../mcp/McpManager'
import { ensureTenantLayout } from '../paths/novaPaths'
import { isValidTenant } from '../paths/novaPathRules'
import { migrateTenant, purgeMigratedLegacy } from '../plugins/tenantMigration'
import type { McpCallResult, McpStatusInfo, McpToolInfo } from '../../shared/types'

// ---------------------------------------------------------------------------
// IPC channel names (kept in sync with src/preload/index.ts)
// ---------------------------------------------------------------------------

export const MCP_CHANNELS = {
  LIST_TOOLS: 'mcp:list-tools',
  CALL_TOOL: 'mcp:call-tool',
  STATUS: 'mcp:status',
  /** 取消某会话全部在途 MCP 调用（用户停止任务），返回取消数量。 */
  CANCEL_TOOLS: 'mcp:cancel-tools',
  /**
   * 租户切换：登录 / 切号 / 登出时由渲染层调用。
   * 传 `{ userId, deviceId }` 加载该账号配置；传 null 表示未登录（停掉全部 server）。
   */
  RELOAD_ACCOUNT: 'mcp:reload-account',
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

  // 租户切换：两维都合法才加载；缺任一维一律按「未登录」处理（fail-closed）。
  ipcMain.handle(
    MCP_CHANNELS.RELOAD_ACCOUNT,
    async (_event, input: unknown): Promise<McpStatusInfo> => {
      const tenant = isValidTenant(input) ? { userId: input.userId, deviceId: input.deviceId } : null
      // 登录后建账号级目录骨架（登录前没有 uid/device，不提前建）。
      if (tenant) {
        ensureTenantLayout(tenant)
        // 旧布局按账号迁移（先复制、成功才标记；不阻塞登录，扫描同时读新旧两套根）。
        void migrateTenant(tenant)
          .then(async (outcome) => {
            if (outcome.status === 'failed') {
              console.warn('[plugins] 旧布局迁移失败，继续使用旧目录:', outcome.error)
              return
            }
            if (outcome.status === 'done') {
              const purged = await purgeMigratedLegacy(tenant)
              if (purged === 'purged') console.log('[plugins] 旧插件目录已过保留期，已清理')
            }
          })
          .catch((e) => console.warn('[plugins] 迁移流程异常:', e))
      }
      return mcpManager.setTenant(tenant)
    }
  )

  ipcMain.handle(
    MCP_CHANNELS.CALL_TOOL,
    (
      _event,
      name: string,
      args: Record<string, unknown>,
      conversationId?: number
    ): Promise<McpCallResult> => mcpManager.callTool(name, args ?? {}, conversationId)
  )

  // 取消链路：用户「停止任务」时由渲染层调用。向各 server 发
  // notifications/cancelled（MCP 标准取消路径），本地在途调用立即以
  // 「已取消」收尾，不再把回合耗时在等待 server 回应上。
  ipcMain.handle(MCP_CHANNELS.CANCEL_TOOLS, (_event, conversationId: unknown) => {
    if (typeof conversationId !== 'number') return { cancelled: 0 }
    return { cancelled: mcpManager.cancelConversationTools(conversationId) }
  })
}