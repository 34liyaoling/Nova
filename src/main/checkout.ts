import { IPC_CHANNELS } from '../shared/ipcChannels'
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import { DEFAULT_BACKEND_ORIGIN, resolveBackendBase } from '../shared/backend'
import { launchMode } from './runtime/launchMode'

/**
 * 内嵌网页收银台 —— 桌面端侧实现。
 *
 * 为什么是应用内子窗口而非系统浏览器：充值是一次**短链路、强上下文**的操作，
 * 用户点「去充值」后应在原地看到支付宝收银台并在完成后自动回到应用刷新余额，
 * 而不是被甩到外部浏览器、断掉与应用的联系。这里用一个带 parent + modal 的
 * BrowserWindow 内嵌后端返回的收银台 HTML。
 *
 * 安全要点：
 *  - 收银台窗口按最小权限起（nodeIntegration:false / contextIsolation:true /
 *    sandbox:true），页面只是第三方（支付宝）内容，绝不给 Node 能力；
 *  - 同一时刻只允许一个收银台窗口，重复调用聚焦已存在的那个；
 *  - 关闭或命中后端回跳结果页即视为流程结束，广播 `billing:checkout-finished`，
 *    由渲染层据此重新拉取余额与流水。
 */

/**
 * 后端域名 —— 与渲染层同源。
 * 生产由构建期 `VITE_BACKEND_URL` 注入，缺省回退共享默认值；换域名只改一处。
 */
const BACKEND_ORIGIN = (
  (import.meta.env.VITE_BACKEND_URL as string | undefined) || DEFAULT_BACKEND_ORIGIN
).replace(/\/$/, '')

/**
 * 主进程直连的后端地址。
 * 渲染层在 dev 下走 Vite 代理（'/api'），主进程拿不到那层代理，必须直连。
 * 判据统一走 launchMode（不能用 app.isPackaged：未打包运行时也会返回 true）。
 */
const BACKEND_BASE = resolveBackendBase(BACKEND_ORIGIN, launchMode.isDevServer)

/** 后端支付完成后的回跳结果页前缀。命中即视为支付流程结束。 */
const RETURN_PATH = '/api/billing/return'

/**
 * 把后端返回的收银台路径解析为「必须仍在后端源上」的绝对 URL。
 *
 * 不能用字符串拼接（`BACKEND_BASE + path`）：若后端（或中间人）返回 `@evil.com/`
 * 形态，拼出的 `https://host@evil.com/` 会把 host 段解析成 userinfo，实际打开
 * evil.com。这里改用 URL 基址解析（`@x` 只会成为路径段），并强制校验：
 *  - 解析后 origin 严格等于后端源（挡掉 `//evil.com`、绝对 URL 等换源形态）；
 *  - 协议只允许 http/https；
 *  - 不得带 userinfo（挡掉 `https://host@evil` 的等价形态）。
 * 任一不满足返回 null，调用方拒绝加载。
 */
function resolveCheckoutUrl(checkoutPath: string): URL | null {
  if (typeof checkoutPath !== 'string' || checkoutPath.length === 0) return null
  let backend: URL
  let resolved: URL
  try {
    backend = new URL(BACKEND_BASE)
    resolved = new URL(checkoutPath, `${BACKEND_BASE}/`)
  } catch {
    return null
  }
  if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null
  if (resolved.origin !== backend.origin) return null
  if (resolved.username !== '' || resolved.password !== '') return null
  return resolved
}

/**
 * 开发模式下的窗口图标，与 `main/index.ts` 的 DEV_ICON 保持同一来源。
 *
 * 打包产物不需要它：Windows 上图标由 electron-builder 从 build/icon.png 生成。
 * 判据统一走 launchMode.isDevServer（不能用 app.isPackaged —— 本机未打包运行时后者会误返回
 * true，导致漏设图标、窗口回落成 Electron 默认图标）。
 */
const DEV_ICON = join(app.getAppPath(), 'build', 'icon.png')

/** 当前进行中的收银台窗口；同一时刻只允许一个。 */
let activeWindow: BrowserWindow | null = null

/**
 * 当前收银台窗口对应的订单号。
 *
 * 窗口会被复用（见 {@link openCheckout}），复用时订单号随之更新，因此它不能是闭包里的常量 ——
 * 否则「已开窗口时再次发起充值」会把完成事件推给过期订单号，渲染层就会去查一笔作废的单。
 */
let activeOutTradeNo: string | null = null

/** 通知所有窗口：一次充值流程已结束，渲染层应刷新余额与流水。 */
function notifyFinished(outTradeNo: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(IPC_CHANNELS.BILLING_CHECKOUT_FINISHED, { outTradeNo })
  }
}

/**
 * 打开内嵌收银台。
 *
 * @param checkoutPath 后端 createRecharge 返回的相对路径（`/api/billing/checkout?token=...`）
 * @param outTradeNo   该笔订单号，随完成事件一并回推给渲染层
 */
export function openCheckout(checkoutPath: string, outTradeNo: string): void {
  // 入口先校验：解析后必须仍在后端源上，否则拒绝开窗（后端返回值不可信）。
  const target = resolveCheckoutUrl(checkoutPath)
  if (!target) {
    console.warn(`[checkout] rejected non-same-origin checkout path: ${String(checkoutPath).slice(0, 200)}`)
    return
  }

  activeOutTradeNo = outTradeNo

  // 同一时刻只允许一个收银台窗口：已存在则复用，但**必须重新加载新订单的收银台页面**。
  // 只 focus 而不刷新的话，后端已按新订单参数生成收银台，用户眼前却仍是旧订单 —— 会出现
  // 「改了金额却按旧金额付款」。同时更新 activeOutTradeNo，保证完成事件推的是当前这笔。
  if (activeWindow && !activeWindow.isDestroyed()) {
    void activeWindow.loadURL(target.href)
    activeWindow.focus()
    return
  }

  const parent = BrowserWindow.getAllWindows()[0]
  const win = new BrowserWindow({
    parent,
    modal: true,
    width: 480,
    height: 720,
    title: '充值',
    // dev 下显式设图标，避免窗口标题栏/任务栏回落成 Electron 默认图标（同 main/index.ts）
    ...(launchMode.isDevServer ? { icon: DEV_ICON } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  })
  activeWindow = win

  // 收银台页内会跳到支付宝（第三方），属预期的页内导航；但第三方页面通过
  // window.open/target=_blank 新开的窗口必须收口：仅 http/https 交系统浏览器，
  // 其余协议（file:/自定义 scheme 等）一律拒绝，防止被外部程序接管。
  win.webContents.setWindowOpenHandler((details) => {
    let protocol = ''
    try {
      protocol = new URL(details.url).protocol
    } catch {
      protocol = ''
    }
    if (protocol === 'https:' || protocol === 'http:') {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  // 只结束一次：命中回跳页和用户关闭都可能触发，用 finished 去重。
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    // 先取当前订单号再清理：窗口被复用过的场景下，它已不再是入参的 outTradeNo
    const doneTradeNo = activeOutTradeNo ?? outTradeNo
    if (activeWindow === win) {
      activeWindow = null
      activeOutTradeNo = null
    }
    if (!win.isDestroyed()) win.close()
    notifyFinished(doneTradeNo)
  }

  // 命中后端回跳结果页 → 支付流程结束。will-navigate 覆盖页面内跳转，
  // did-navigate 作为服务端 302 等场景的兜底。
  const checkReturn = (url: string): void => {
    if (url.startsWith(`${BACKEND_BASE}${RETURN_PATH}`)) finish()
  }
  win.webContents.on('will-navigate', (_event, url) => checkReturn(url))
  win.webContents.on('did-navigate', (_event, url) => checkReturn(url))

  // 用户手动关闭窗口 → 同样视为流程结束（可能付款中途放弃，也让渲染层刷新一次）。
  win.on('closed', () => {
    const doneTradeNo = activeOutTradeNo ?? outTradeNo
    if (activeWindow === win) {
      activeWindow = null
      activeOutTradeNo = null
    }
    if (!finished) {
      finished = true
      notifyFinished(doneTradeNo)
    }
  })

  void win.loadURL(target.href)
}

/**
 * 注册收银台 IPC。必须在 app ready 之后调用。
 */
export function registerCheckoutHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.BILLING_OPEN_CHECKOUT,
    (_event, checkoutPath: string, outTradeNo: string) => openCheckout(checkoutPath, outTradeNo)
  )
}