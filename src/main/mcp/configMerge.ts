/**
 * MCP 配置合并（spec §1.9，fail-closed）。
 *
 * <p>内置基线（{@code windows}/{@code codesearch}）→ 账号配置覆盖，但安全项**只允许收紧**：</p>
 * <ul>
 *   <li>{@code denyTools} 取并集（任一层拒绝即拒绝）；</li>
 *   <li>{@code readOnlyTools} 取交集（基线声明过时，账号只能减少不能新增）；</li>
 *   <li>{@code allowTools} 同理取交集；</li>
 *   <li>{@code exposeReadOnlyWithoutPath} 取与（基线不允许时账号无法打开）。</li>
 * </ul>
 *
 * <p>市场/用户自己新增的 server 没有基线，按账号配置原样生效 —— 否则插件清单里的
 * 只读直出会全部失效。纯函数，便于单测。</p>
 */
import type { McpServerConfig } from './McpManager'

export interface ServerConfigMap {
  servers: Record<string, McpServerConfig>
}

function union(base: string[] | undefined, override: string[] | undefined): string[] | undefined {
  const merged = new Set<string>([...(base ?? []), ...(override ?? [])])
  return merged.size > 0 ? Array.from(merged) : undefined
}

function intersect(
  base: string[] | undefined,
  override: string[] | undefined
): string[] | undefined {
  if (!base) return undefined
  const allowed = new Set(override ?? [])
  const merged = base.filter((t) => allowed.has(t))
  return merged.length > 0 ? merged : undefined
}

/** 合并单个 server：安全项收紧，其余字段账号覆盖。 */
export function mergeServerConfig(
  base: McpServerConfig | undefined,
  override: McpServerConfig
): McpServerConfig {
  if (!base) return override
  return {
    ...override,
    denyTools: union(base.denyTools, override.denyTools),
    readOnlyTools: intersect(base.readOnlyTools, override.readOnlyTools),
    allowTools: intersect(base.allowTools, override.allowTools),
    exposeReadOnlyWithoutPath:
      Boolean(base.exposeReadOnlyWithoutPath) && Boolean(override.exposeReadOnlyWithoutPath),
    env:
      base.env || override.env
        ? { ...(base.env ?? {}), ...(override.env ?? {}) }
        : undefined
  }
}

/** 合并整份配置：基线里有的 server 逐个收紧；账号新增的原样保留。 */
export function mergeServerConfigs(
  baseline: ServerConfigMap,
  account: ServerConfigMap
): ServerConfigMap {
  const servers: Record<string, McpServerConfig> = { ...account.servers }
  for (const [name, baseCfg] of Object.entries(baseline.servers)) {
    const override = account.servers[name]
    if (!override) {
      // 账号配置里删掉内置 server = 显式停用，尊重用户意图（不强行复活）。
      continue
    }
    servers[name] = mergeServerConfig(baseCfg, override)
  }
  return { servers }
}
