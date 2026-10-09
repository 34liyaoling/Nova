import { app, BrowserWindow, ipcMain } from 'electron'
import { DEFAULT_BACKEND_ORIGIN } from '../shared/backend'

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
 * 渲染层在 dev 下走 Vite 代理（'/api'），主进程拿不到那层代理，必须直连，
 * 所以这里按「是否打包」切换，与渲染层 / webLogin 保持一致。
 */
const BACKEND_BASE = app.isPackaged ? BACKEND_ORIGIN : 'http://localhost:8080'

/** 后端支付完成后的回跳结果页前缀。命中即视为支付流程结束。 */
const RETURN_PATH = '/api/billing/return'

/** 当前进行中的收银台窗口；同一时刻只允许一个。 */
let activeWindow: BrowserWindow | null = null

/** 通知所有窗口：一次充值流程已结束，渲染层应刷新余额与流水。 */
function notifyFinished(outTradeNo: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('billing:checkout-finished', { outTradeNo })
  }
}

/**
 * 打开内嵌收银台。
 *
 * @param checkoutPath 后端 createRecharge 返回的相对路径（`/api/billing/checkout?token=...`）
 * @param outTradeNo   该笔订单号，随完成事件一并回推给渲染层
 */
export function openCheckout(checkoutPath: string, outTradeNo: string): void {
  // 同一时刻只允许一个收银台：已存在则聚焦复用，不叠加多个收银台窗口。
  if (activeWindow && !activeWindow.isDestroyed()) {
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
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  })
  activeWindow = win

  // 只结束一次：命中回跳页和用户关闭都可能触发，用 finished 去重。
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    if (activeWindow === win) activeWindow = null
    if (!win.isDestroyed()) win.close()
    notifyFinished(outTradeNo)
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
    if (activeWindow === win) activeWindow = null
    if (!finished) {
      finished = true
      notifyFinished(outTradeNo)
    }
  })

  void win.loadURL(`${BACKEND_BASE}${checkoutPath}`)
}

/**
 * 注册收银台 IPC。必须在 app ready 之后调用。
 */
export function registerCheckoutHandlers(): void {
  ipcMain.handle(
    'billing:open-checkout',
    (_event, checkoutPath: string, outTradeNo: string) => openCheckout(checkoutPath, outTradeNo)
  )
}