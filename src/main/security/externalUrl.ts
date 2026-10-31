/**
 * 外部链接策略（P6）。
 *
 * <p>渲染层要求打开外部链接时，主进程只放行 **https + 白名单域名**：
 * 归档来源（GitHub）与官方文档/站点；插件清单里声明的 {@code archiveHosts}
 * 在下载通道已单独受控，这里也一并纳入白名单，供「来源仓库」之类的跳转使用。</p>
 */
import { URL } from 'node:url'

/** 归档下载允许的默认域名（与 installer 共用一份，避免两处漂移）。 */
export const ARCHIVE_HOSTS = ['codeload.github.com', 'github.com']

/** 允许在系统浏览器打开的外部域名。 */
export const EXTERNAL_URL_HOSTS = new Set([
  ...ARCHIVE_HOSTS,
  'docs.anthropic.com',
  'thenova.fun',
  'www.thenova.fun'
])

/** 是否为允许打开的外部链接（https + 白名单）。 */
export function isAllowedExternalUrl(raw: unknown, extraHosts: string[] = []): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  return EXTERNAL_URL_HOSTS.has(parsed.hostname) || extraHosts.includes(parsed.hostname)
}

/** 归档域名是否在白名单内（下载通道用）。 */
export function isAllowedArchiveHost(host: string, extraHosts: string[] = []): boolean {
  return host === 'codeload.github.com' || host === 'github.com' || extraHosts.includes(host)
}
