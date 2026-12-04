import { IPC_CHANNELS } from '../shared/ipcChannels'
import { BrowserWindow, ipcMain, shell } from 'electron'
import { createServer, type Server } from 'http'
import { randomBytes } from 'crypto'
import { saveTokens } from './tokenStore'
import { DEFAULT_BACKEND_ORIGIN, resolveBackendBase } from '../shared/backend'
import { launchMode } from './runtime/launchMode'

/**
 * 网页登录（Web Login）—— 桌面端侧实现。
 *
 * 为什么需要这条链路：桌面端不直接收密码，而是把用户送到官网登录页，
 * 但浏览器是独立进程，没法回调桌面端的函数，所以用「本地回环」接力：
 *
 *   ① 桌面端在本机 127.0.0.1 上开一个**临时** HTTP 服务（随机端口，仅本机可访问）；
 *   ② 用系统浏览器打开官网登录页，并把 redirect_uri 与 state 作为查询参数带过去；
 *   ③ 用户在官网登录成功后，浏览器跳到 redirect_uri（就是这个本地地址）；
 *   ④ 桌面端校验 state 一致后，拿 ticket 调后端 /api/auth/weblogin/exchange 换令牌，
 *      用 safeStorage 加密落盘，再通知渲染层刷新登录态；
 *   ⑤ 给浏览器返回一个"登录成功，请返回 Nova"的页面，然后关掉本地服务。
 *
 * 这是 RFC 8252（OAuth 2.0 for Native Apps）给原生应用推荐的方案：
 * 免注册系统协议、免管理员权限、开发环境也能跑通。
 *
 * 安全要点：
 *  - 服务器只绑 127.0.0.1，外部网络访问不到；
 *  - 端口随机；state 随机且只存在内存，校验不一致一律拒绝（防伪造/劫持回调）；
 *  - ticket 由后端保证一次性 + 120 秒，桌面端拿到即用、用完即弃。
 */

/**
 * 后端 / 官网域名 —— 与渲染层同源。
 * 生产由构建期 `VITE_BACKEND_URL`（.env.production）注入，缺省回退共享默认值；
 * 换域名只需改 .env.production，这里与 CSP、渲染层都会自动跟随。
 */
const BACKEND_ORIGIN = (
  (import.meta.env.VITE_BACKEND_URL as string | undefined) || DEFAULT_BACKEND_ORIGIN
).replace(/\/$/, '')

/** 官网登录页地址。官网尚未上线，该功能由渲染层开关控制（默认关闭）。 */
const OFFICIAL_LOGIN_URL = `${BACKEND_ORIGIN}/login`

/**
 * 主进程直连的后端地址。
 * 渲染层在 dev 下走 Vite 代理（'/api'），主进程拿不到那层代理，必须直连。
 * 判据统一走 launchMode（不能用 app.isPackaged：未打包运行时也会返回 true）。
 */
const BACKEND_BASE = resolveBackendBase(BACKEND_ORIGIN, launchMode.isDevServer)

/**
 * 注册入口：桌面端固定打开后端这个跳板地址，由后端 302 到真正的官网注册页。
 *
 * 注册页在哪个域名，只由后端的 `app.register.page-url` 决定 —— 官网将来换域名，
 * 改后端一个环境变量即可，已发布的桌面端无需重新打包。
 * 用 BACKEND_BASE 而非写死官网域名，dev 下自然打到本地后端。
 */
const REGISTER_ENTRY = `${BACKEND_BASE}/api/auth/register-entry`

/** 等待回调的上限。后端票据只有 120 秒，这里留点余量即可。 */
const WAIT_TIMEOUT_MS = 3 * 60 * 1000

const CALLBACK_PATH = '/callback'

interface WebLoginResult {
  ok: boolean
  error?: string
}

/** 当前进行中的一次网页登录；同一时刻只允许一个。 */
let active: { server: Server; timer: NodeJS.Timeout } | null = null

function page(title: string, detail: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       background:#fafafb;color:#111827;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
  .card{max-width:420px;padding:32px;text-align:center}
  h1{margin:0 0 12px;font-size:20px;font-weight:600}
  p{margin:0;color:#4b5563;font-size:14px;line-height:1.6}
</style></head><body><div class="card"><h1>${title}</h1><p>${detail}</p></div></body></html>`
}

/** 关掉本地服务与定时器（幂等）。 */
function closeActive(): void {
  if (!active) return
  clearTimeout(active.timer)
  try {
    active.server.close()
  } catch {
    /* 已关闭 */
  }
  active = null
}

function notifyRenderer(result: WebLoginResult): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(IPC_CHANNELS.WEB_LOGIN_RESULT, result)
  }
}

/** 登录成功后把窗口拉到前台 —— 回环方案不会自动唤起应用，这一步补上体验。 */
function focusAppWindow(): void {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/** 用票据换令牌并落盘。 */
async function exchangeTicket(ticket: string): Promise<boolean> {
  const response = await fetch(`${BACKEND_BASE}/api/auth/weblogin/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket })
  })
  if (!response.ok) return false

  const data = (await response.json()) as { accessToken?: string; refreshToken?: string }
  if (!data.accessToken || !data.refreshToken) return false

  await saveTokens(data.accessToken, data.refreshToken)
  return true
}

function reply(res: import('http').ServerResponse, status: number, title: string, detail: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(page(title, detail))
}

/**
 * 发起一次网页登录：打开系统浏览器并等待回调。
 *
 * 立即返回（只表示"浏览器已打开"）；真正的结果通过 `web-login:result` 事件推给渲染层，
 * 避免 IPC 长时间挂起。
 */
export async function startWebLogin(): Promise<WebLoginResult> {
  closeActive()

  const state = randomBytes(24).toString('base64url')
  const server = createServer()

  server.on('request', (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (url.pathname !== CALLBACK_PATH) {
        reply(res, 404, '地址无效', '请回到 Nova 重新发起登录。')
        return
      }

      // state 必须与本次发起时一致：不一致说明这条回调不是我们这一轮等的那条，
      // 拒绝即可，但不关闭服务 —— 真正的回调仍可能到达。
      if (url.searchParams.get('state') !== state) {
        reply(res, 400, '校验失败', '本次登录请求已失效，请回到 Nova 重新发起。')
        return
      }

      const ticket = url.searchParams.get('ticket')
      if (!ticket) {
        reply(res, 400, '缺少登录凭据', '请回到 Nova 重新发起登录。')
        return
      }

      const ok = await exchangeTicket(ticket).catch(() => false)
      reply(
        res,
        ok ? 200 : 401,
        ok ? '登录成功' : '登录失败',
        ok ? '可以关闭此页面，返回 Nova 继续使用。' : '登录凭据无效或已过期，请回到 Nova 重试。'
      )

      closeActive()
      if (ok) focusAppWindow()
      notifyRenderer(ok ? { ok: true } : { ok: false, error: '登录凭据无效或已过期' })
    })()
  })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
  } catch (err) {
    server.close()
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  const address = server.address()
  if (!address || typeof address === 'string') {
    closeActive()
    return { ok: false, error: '本地回调端口分配失败' }
  }

  const redirectUri = `http://127.0.0.1:${address.port}${CALLBACK_PATH}`
  const loginUrl = `${OFFICIAL_LOGIN_URL}?redirect_uri=${encodeURIComponent(
    redirectUri
  )}&state=${encodeURIComponent(state)}`

  const timer = setTimeout(() => {
    closeActive()
    notifyRenderer({ ok: false, error: '等待网页登录超时' })
  }, WAIT_TIMEOUT_MS)

  // 先把 active 挂上，再打开浏览器：回调可能在 openExternal 返回前后立刻到达。
  active = { server, timer }

  try {
    await shell.openExternal(loginUrl)
  } catch {
    closeActive()
    return { ok: false, error: '无法打开系统浏览器' }
  }

  return { ok: true }
}

/**
 * 打开系统浏览器去官网注册。
 *
 * 注册全流程在官网完成，桌面端不再做应用内注册。注册成功后用户回到 Nova，
 * 用应用内的登录表单登录（或走网页登录）。这里只负责把浏览器打开，不等待回调。
 */
export async function openWebRegister(): Promise<WebLoginResult> {
  try {
    await shell.openExternal(REGISTER_ENTRY)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 注册网页登录 IPC。必须在 app ready 之后调用。
 */
export function registerWebLoginHandlers(): void {
  ipcMain.handle('auth:web-login/start', () => startWebLogin())
  ipcMain.handle('auth:web-register/open', () => openWebRegister())
}