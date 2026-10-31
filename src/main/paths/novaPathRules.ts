/**
 * 租户路径规则（纯函数，不依赖 Electron，便于单测）。
 *
 * <p>租户 = (userId, deviceId)。缺少任一维度即视为「无租户上下文」，
 * 调用方必须显式降级（不启动、不读取任何账号级数据），禁止回退到上一个租户。</p>
 */
import { join } from 'node:path'

/** 客户端生成的 UUID v4（大小写均可）。 */
export const DEVICE_ID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export interface TenantContext {
  userId: number
  deviceId: string
}

/** 严格校验租户上下文：两个维度都必须合法。 */
export function isValidTenant(input: unknown): input is TenantContext {
  if (!input || typeof input !== 'object') return false
  const t = input as { userId?: unknown; deviceId?: unknown }
  return (
    typeof t.userId === 'number' &&
    Number.isInteger(t.userId) &&
    t.userId > 0 &&
    typeof t.deviceId === 'string' &&
    DEVICE_ID_RE.test(t.deviceId)
  )
}

/** 账号标识必须为正整数；不合法的值直接抛错（fail-closed，绝不拼出 `NaN` 目录）。 */
function requireUserId(userId: number): number {
  if (!Number.isInteger(userId) || userId <= 0) throw new Error('用户标识非法')
  return userId
}

/** 租户维度必须完整合法：deviceId 只允许 UUID，杜绝 `..` / 绝对路径注入目录。 */
function requireTenant(t: TenantContext): TenantContext {
  if (!isValidTenant(t)) throw new Error('租户上下文非法')
  return t
}

// ── 设备级（与账号无关，启动时即可建）────────────────────────────────────

/** `<base>/state/device-id`：本机设备 UUID（设备级，跨账号共用）。 */
export function deviceIdFile(base: string): string {
  return join(base, 'state', 'device-id')
}

/** `<base>/cache`：可整目录清空的共享缓存根。 */
export function cacheDir(base: string): string {
  return join(base, 'cache')
}

/** `<base>/cache/market/<sha256>.zip`：插件包缓存（跨账号共享，只共享字节）。 */
export function marketCacheDir(base: string): string {
  return join(cacheDir(base), 'market')
}

/** `<base>/logs`：运行日志（应用级，可删）。 */
export function logsDir(base: string): string {
  return join(base, 'logs')
}

// ── 账号级（登录后才有 uid/device，禁止在登录前调用）───────────────────

/** `<base>/plugins/<userId>/<deviceId>`：插件文件根（含 skills/agents/mcp 或包目录）。 */
export function pluginsDir(base: string, t: TenantContext): string {
  requireTenant(t)
  return join(base, 'plugins', String(t.userId), t.deviceId)
}

/** `<base>/plugin-data/<userId>/<deviceId>`：插件运行时用户数据（卸载保留）。 */
export function pluginDataDir(base: string, t: TenantContext): string {
  requireTenant(t)
  return join(base, 'plugin-data', String(t.userId), t.deviceId)
}

/** `<base>/config/<userId>/<deviceId>`：账号配置目录。 */
export function tenantConfigDir(base: string, t: TenantContext): string {
  requireTenant(t)
  return join(base, 'config', String(t.userId), t.deviceId)
}

/** `<base>/config/<userId>/<deviceId>/plugin-config.json`：MCP / 插件配置。 */
export function tenantConfigFile(base: string, t: TenantContext): string {
  return join(tenantConfigDir(base, t), 'plugin-config.json')
}

/** `<base>/mcps/<userId>/<deviceId>`：MCP 连接状态（与配置分离）。 */
export function mcpStateDir(base: string, t: TenantContext): string {
  requireTenant(t)
  return join(base, 'mcps', String(t.userId), t.deviceId)
}

/** `<base>/memory/<userId>`：记忆缓存（权威在服务端，可重建）。 */
export function memoryDir(base: string, userId: number): string {
  return join(base, 'memory', String(requireUserId(userId)))
}

/** `<base>/state/<userId>.json`：迁移标记、窗口状态等账号级状态。 */
export function stateFile(base: string, userId: number): string {
  return join(base, 'state', `${requireUserId(userId)}.json`)
}

// ── 旧布局（userData 下，P2 迁移期只读兼容）──────────────────────────────

/** 旧整机配置：`<base>/mcp.json`（只读兼容来源，迁移后不删）。 */
export function legacyMcpConfigFile(base: string): string {
  return join(base, 'mcp.json')
}

/** 旧设备标识：`<base>/device-id`（迁移时复制到 `state/device-id`，不删）。 */
export function legacyDeviceIdFile(base: string): string {
  return join(base, 'device-id')
}

/** 旧插件根：`<base>/market/<userId>/<deviceId>`。 */
export function legacyPluginsDir(base: string, t: TenantContext): string {
  requireTenant(t)
  return join(base, 'market', String(t.userId), t.deviceId)
}

/** 旧插件缓存：`<base>/market-cache`。 */
export function legacyMarketCacheDir(base: string): string {
  return join(base, 'market-cache')
}

/** 旧账号配置：`<base>/config/<userId>/<deviceId>`（P0 落盘位置）。 */
export function legacyTenantConfigFile(base: string, t: TenantContext): string {
  requireTenant(t)
  return join(base, 'config', String(t.userId), t.deviceId, 'plugin-config.json')
}

/** 日志与诊断用的租户标识（不含任何凭据）。 */
export function tenantKey(t: TenantContext): string {
  return `${t.userId}/${t.deviceId}`
}
