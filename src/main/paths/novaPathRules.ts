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

/** `<base>/config/<userId>/<deviceId>` */
export function tenantConfigDir(base: string, t: TenantContext): string {
  return join(base, 'config', String(t.userId), t.deviceId)
}

/** `<base>/config/<userId>/<deviceId>/plugin-config.json` */
export function tenantConfigFile(base: string, t: TenantContext): string {
  return join(tenantConfigDir(base, t), 'plugin-config.json')
}

/** 旧版整机配置：`<base>/mcp.json`（只读兼容来源，迁移后不删）。 */
export function legacyMcpConfigFile(base: string): string {
  return join(base, 'mcp.json')
}

/** 日志与诊断用的租户标识（不含任何凭据）。 */
export function tenantKey(t: TenantContext): string {
  return `${t.userId}/${t.deviceId}`
}
