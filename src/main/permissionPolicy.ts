import type { Session } from 'electron'

/**
 * 主进程的权限策略：给渲染层加一道「默认拒绝」。
 *
 * <p><b>为什么需要</b>：Electron 在没有安装 handler 时，对摄像头、麦克风、屏幕共享、
 * 地理位置、通知、剪贴板读取等请求是**一律放行**的。本项目主窗口只加载自身来源、CSP 也收得很紧，
 * 风险不高，但一旦渲染层被注入（第三方内容、依赖投毒），这些能力就是现成的提权面。
 * 默认拒绝 + 白名单是唯一不会随代码演进悄悄失效的写法。</p>
 *
 * <p><b>白名单只有一项</b>：`clipboard-sanitized-write`。复制按钮走的是
 * `navigator.clipboard.writeText`，它需要的正是这个权限；拒绝掉会把「复制」全部弄坏。
 * 其余一律拒绝 —— 产品里没有任何需要它们的功能。</p>
 */

/** 允许的权限（其余全拒）。新增前先问：这个能力被注入后能造成什么后果？ */
const ALLOWED_PERMISSIONS = new Set<string>(['clipboard-sanitized-write'])

/**
 * 取 URL 的来源，兼容 `nova://` 这类自定义协议。
 *
 * <p>刻意不用 `new URL(u).origin`：WHATWG 里非特殊协议的 origin 恒为字符串 `"null"`，
 * 拿它跟 `'nova://renderer'` 比较永远不相等 —— 本项目原来的导航白名单就踩了这个坑，
 * 等于「只允许留在自身来源内」被实现成了「拦下所有导航」。
 * `protocol//host` 对 http(s) 与自定义协议给出一致的结果。</p>
 */
export function originOf(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    if (!u.protocol || !u.host) return ''
    return `${u.protocol}//${u.host}`.toLowerCase()
  } catch {
    return ''
  }
}

/** 纯判定函数（便于单测）：该来源是否可以拿这个权限。 */
export function isPermissionAllowed(
  permission: string,
  requestingUrl: string,
  allowedOrigin: string
): boolean {
  if (!ALLOWED_PERMISSIONS.has(permission)) return false
  const origin = originOf(requestingUrl)
  return !!origin && !!allowedOrigin && origin === allowedOrigin.toLowerCase()
}

/** 与 Electron webContents 的最小结构契约（只为取页面 URL，不引入类型依赖）。 */
type WebContentsLike = { getURL?: () => string } | null | undefined

/** 取请求发生的页面 URL：优先用 Electron 给的精确 URL，拿不到再回落到 webContents。 */
function resolveRequestingUrl(wc: WebContentsLike, fallback: string): string {
  if (fallback) return fallback
  try {
    return wc?.getURL?.() ?? ''
  } catch {
    return ''
  }
}

/**
 * 安装权限策略。挂在 defaultSession 上即覆盖主窗口与收银台等所有窗口。
 *
 * @param ses           目标 session（通常是 session.defaultSession）
 * @param allowedOrigin 唯一可信来源（dev = dev server 来源；打包 = nova://renderer）
 */
export function applyPermissionPolicy(ses: Session, allowedOrigin: string): void {
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const url = resolveRequestingUrl(
      wc as WebContentsLike,
      (details as { requestingUrl?: string } | undefined)?.requestingUrl ?? ''
    )
    const ok = isPermissionAllowed(permission, url, allowedOrigin)
    if (!ok) {
      console.warn(`[permission] 拒绝 ${permission} ← ${originOf(url) || url || '(未知来源)'}`)
    }
    callback(ok)
  })

  // 检查 handler 是同步的：requestingOrigin 本身就是一个来源字符串；
  // 个别调用点会给空串，此时回落到 webContents 的当前 URL。
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    if (!ALLOWED_PERMISSIONS.has(permission)) return false
    const url = requestingOrigin || resolveRequestingUrl(wc as WebContentsLike, '')
    return isPermissionAllowed(permission, url, allowedOrigin)
  })
}
