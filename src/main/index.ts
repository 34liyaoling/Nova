import {
  app,
  shell,
  BrowserWindow,
  Menu,
  ipcMain,
  nativeTheme,
  protocol,
  net
} from 'electron'
import { appendFile } from 'fs/promises'
import { join, normalize } from 'path'
import { tmpdir, release } from 'os'
import { pathToFileURL } from 'url'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { registerFileHandlers } from './ipc/fileHandlers'
import { registerTokenStoreHandlers } from './tokenStore'
import { registerWebLoginHandlers } from './webLogin'

// 注册 nova:// 自定义协议（必须在 app ready 之前调用）：
// standard 使渲染进程获得确定性的 Origin（nova://renderer），替代 file:// 的
// null Origin，让后端 CORS 白名单可以精确指认桌面端，而不是模糊的 null。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'nova',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  }
])

/**
 * Write events to a crash log so we can diagnose the "dev process dies
 * while sending a message" issue even when the terminal output is gone.
 * Written to the OS temp dir to avoid permission / not-ready problems.
 */
function crashLog(line: string): void {
  const file = join(tmpdir(), 'nova-crash.log')
  appendFile(file, `${new Date().toISOString()}  ${line}\n`).catch(() => {})
}

// Catch uncaught errors in the main process so a failure doesn't silently
// kill electron-vite dev without a trace.
process.on('uncaughtException', (err) => {
  crashLog(`[uncaughtException] ${err?.stack ?? err}`)
})
process.on('unhandledRejection', (reason) => {
  crashLog(`[unhandledRejection] ${String(reason)}`)
})

// 单实例锁：避免同一 exe 打开多个实例
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
}
app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0]
  if (win) {
    if (win.isMinimized()) win.restore()
    win.focus()
  }
})

/**
 * 窗口不再挂应用菜单栏：`Menu.setApplicationMenu(null)` 已移除菜单，
 * 顶部交互（新建任务等）由渲染进程 TopBar 承担；窗口按钮走系统原生叠层。
 * 编辑类快捷键（复制/粘贴/全选）由 Chromium 内建处理，不依赖菜单。
 */

/**
 * 生产环境不再起本地反代：改走 Bearer token（Authorization 头）直连云端，
 * token 由主进程 safeStorage 加密存储，渲染页用 file:// 加载即可。
 */

/**
 * 标题栏叠层（Windows / Linux）。
 *
 * 为什么不再自绘窗口按钮：`frame: false` 会连带丢掉 Windows 11 的 Snap Layouts ——
 * 鼠标悬停最大化按钮时那组贴边布局选项是**系统绘制的**，无边框窗口拿不到。
 * 改用 `titleBarStyle: 'hidden'` + 原生叠层，系统按钮由 Windows 自己画，
 * Snap Layouts 随之回来，同时外观仍可被应用控制。
 *
 * 颜色必须与渲染层 --background 同源，否则会出现「深色界面 + 浅色标题栏」：
 *   浅色 250 250 251 → #fafafb，深色 17 17 19 → #111113
 * 字体色取 --foreground：
 *   浅色 17 24 39 → #111827，深色 228 229 233 → #e4e5e9
 */
const TITLEBAR_HEIGHT = 48 // 与渲染层 TopBar 的 h-12 对齐
const OVERLAY_LIGHT = { color: '#fafafb', symbolColor: '#111827' }
const OVERLAY_DARK = { color: '#111113', symbolColor: '#e4e5e9' }

/**
 * Mica 系统背景材质是否可用。
 *
 * `setBackgroundMaterial` 官方注明只支持 Windows 11 22H2 及以上（build 22621），
 * 更早的系统——含 Windows 10——上是静默无效：不报错，也没有任何效果。
 *
 * 必须用 build 号判定，不能看 major 版本：Windows 11 的 `release()` 仍然是
 * `10.0.22621`，major 同为 10。判定只做一次，系统版本不会在运行中变化。
 */
const MICA_MIN_BUILD = 22621
function detectMica(): boolean {
  if (process.platform !== 'win32') return false
  const build = Number(release().split('.')[2])
  return Number.isFinite(build) && build >= MICA_MIN_BUILD
}
const MICA_ENABLED = detectMica()

/**
 * macOS 红绿灯（traffic light）在 48px 条内的垂直居中位置。
 *
 * 用 `hidden` 而不是 `hiddenInset`：hiddenInset 的垂直位移是按系统标准标题栏
 * （约 28px）算出来的固定量，放进我们的 48px TopBar 会明显偏上；而且
 * `trafficLightPosition` 只在 `hidden` 下生效（官方示例即 hidden + 该选项）。
 * 灯组高 12px，故 y = (48 - 12) / 2 = 18。
 *
 * x=16 是左边距。灯组总宽 52px（3 × 12px + 2 × 8px 间隔）→ 右缘在 68px，
 * 渲染层 TopBar 的左侧内容因此要从 80px 起（见 TopBar 的 pl-[80px]），两者必须一起改。
 */
const TRAFFIC_LIGHT_SIZE = 12
const TRAFFIC_LIGHT_X = 16
const TRAFFIC_LIGHT_Y = Math.round((TITLEBAR_HEIGHT - TRAFFIC_LIGHT_SIZE) / 2)

/** 窗口底色，避免启动瞬间白闪（与 --background 同源）。 */
function windowBackground(): string {
  return nativeTheme.shouldUseDarkColors ? OVERLAY_DARK.color : OVERLAY_LIGHT.color
}

/**
 * 叠层按钮区域的配色。
 *
 * 有 Mica 时底色必须给**全透明色**：那块区域是 Chromium 自绘的一个 view，
 * 用实色就会在 TopBar 右端把材质挖掉一块（只有 `SkColorGetA < opaque` 时
 * Electron 才让系统背景透出来）。无 Mica 时仍用与 --background 同源的实色。
 *
 * 字体色两种情况下都要显式给：叠层按钮是系统画的，但它读的是应用给的值，
 * 不跟着主题自己变。
 */
function overlayPalette(): { color: string; symbolColor: string } {
  return {
    color: MICA_ENABLED ? '#00000000' : windowBackground(),
    symbolColor: nativeTheme.shouldUseDarkColors
      ? OVERLAY_DARK.symbolColor
      : OVERLAY_LIGHT.symbolColor
  }
}

/**
 * 把当前 nativeTheme 的亮暗结果刷到标题栏叠层上。
 *
 * 必须同时被两个时机调用：窗口创建时（初始上色）与 nativeTheme 'updated'
 * 事件（用户在系统里切了亮暗，或渲染层回报了新主题）。
 */
function applyTitleBarOverlay(win: BrowserWindow): void {
  if (process.platform === 'darwin') return
  if (typeof win.setTitleBarOverlay !== 'function') return
  win.setTitleBarOverlay({ height: TITLEBAR_HEIGHT, ...overlayPalette() })
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'Nova - AI Assistant',
    show: false,
    autoHideMenuBar: true,
    // 窗口底：Mica 可用时交给系统材质，同时**保留一层不透明的主题底色兜底**。
    //
    // 为什么 Mica 时也要给 `backgroundColor`：Electron 33 存在已知 bug
    // （electron#45456，官方在 34/35 才修复）—— Windows 上带 backgroundMaterial 的
    // 窗口一旦最大化就会丢失材质效果。材质一丢，渲染层刻意让开的那些透明区域
    // （body / TopBar / Sidebar）背后就没有任何底色，合成结果是纯黑，且退出最大化
    // 也不会自行恢复。有了这层不透明帧色，最差也只是退化成主题底色，不会出现黑块。
    //
    // 帧色走 COLORREF、没有 alpha 位，所以必须是与 --background 同源的不透明色。
    backgroundColor: windowBackground(),
    ...(MICA_ENABLED ? { backgroundMaterial: 'mica' as const } : {}),
    // 标题栏：Windows/Linux 用 hidden + 原生叠层按钮（保住 Snap Layouts）；
    // macOS 用 hidden + trafficLightPosition 把红绿灯垂直居中到 48px 条内
    // （hiddenInset 是固定位移、不接收该选项，在 48px 条里会偏上）。
    // 两端都保留 native 窗口控件，不需要应用自绘。渲染进程的 TopBar 仍需自己声明
    // -webkit-app-region: drag 作为拖拽区；macOS 还需左侧留白让开红绿灯。
    // 全程不加 `transparent: true`：它会把窗口变成 layered window 并禁掉系统
    // 最大化路径（双击标题栏 / 系统菜单 → Windows 上的 Snap Layouts 一并失效），
    // 而 Mica 并不需要它。
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hidden' as const,
          trafficLightPosition: { x: TRAFFIC_LIGHT_X, y: TRAFFIC_LIGHT_Y }
        }
      : {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: { height: TITLEBAR_HEIGHT, ...overlayPalette() }
        }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // 渲染进程隔离兜底：关闭 Node 集成、强制 context 隔离，renderer 只能通过
      // preload 中 contextBridge 暴露的白名单 API 与主进程通信。
      // sandbox 保持 false：preload 构建经 externalizeDepsPlugin 外置了
      // `@electron-toolkit/preload`，而沙箱化 preload 的 require 只允许 electron
      // 与有限内置模块，无法加载该 node_modules 包；开启 sandbox 会使 preload
      // 加载失败。因此以 nodeIntegration:false + contextIsolation:true 作隔离兜底。
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // 把「Mica 是否真的生效」传给 preload（再经 contextBridge 给渲染层）。
      // 渲染层不能按「是不是 Windows」来判断：Win10 上材质是静默无效的，
      // 按平台分支会把侧栏底色一起弄丢。preload 用 process.argv 读取。
      additionalArguments: MICA_ENABLED ? ['--nova-mica'] : []
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  // 叠层按钮由系统绘制，但其底色/字体色是应用给的静态值，不会自己跟随主题，
  // 因此窗口重建时要重新上一次色。
  applyTitleBarOverlay(mainWindow)

  // 最大化 / 还原 / 全屏切换时重新下发一次材质与叠层配色。
  //
  // 起因同上：Electron 33 的 backgroundMaterial 在最大化后会丢失（#45456）。
  // 这里在状态变化的每个时机都重新应用一次，尽量把材质救回来；即便救不回，
  // 窗口构造里的 backgroundColor 也已兜住，不会出现黑块。
  const reapplyChrome = (): void => {
    if (MICA_ENABLED && typeof mainWindow.setBackgroundMaterial === 'function') {
      mainWindow.setBackgroundMaterial('mica')
    }
    applyTitleBarOverlay(mainWindow)
  }
  mainWindow.on('maximize', reapplyChrome)
  mainWindow.on('unmaximize', reapplyChrome)
  mainWindow.on('restore', reapplyChrome)
  mainWindow.on('enter-full-screen', reapplyChrome)
  mainWindow.on('leave-full-screen', reapplyChrome)

  mainWindow.webContents.setWindowOpenHandler((details) => {
    // 协议白名单：仅允许 http/https/mailto 交由系统打开，其余协议一律拒绝，
    // 防止 window.open 触发 file://、自定义 scheme 等被外部程序接管的风险。
    let protocol = ''
    try {
      protocol = new URL(details.url).protocol
    } catch {
      protocol = ''
    }
    if (protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:') {
      shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  // Detect renderer-process crashes (e.g. an uncaught JS error that killed
  // the renderer during message streaming) and record the reason.
  mainWindow.webContents.on(
    'render-process-gone',
    (_event, details: Electron.RenderProcessGoneDetails) => {
      crashLog(
        `[render-process-gone] reason=${details.reason} exitCode=${
          details.exitCode
        }`
      )
    }
  )
  mainWindow.webContents.on('unresponsive', () => {
    crashLog('[renderer-unresponsive]')
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    // 生产：nova:// 协议加载渲染产物（Origin = nova://renderer），
    // API 走 Bearer token 直连云端
    mainWindow.loadURL('nova://renderer/index.html')
  }
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return

  // Set app user model id for Windows notifications/taskbar
  electronApp.setAppUserModelId('com.electron.nova')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // Register all file-system and command IPC handlers BEFORE the window
  // is created, so they are available as soon as the renderer loads.
  registerFileHandlers()
  registerTokenStoreHandlers()
  registerWebLoginHandlers()

  // 生产：nova:// 协议映射到构建产物目录，替代 file:// 加载渲染页面。
  // 这样渲染进程 Origin 是可指认的 nova://renderer，而非 null。
  const RENDERER_ROOT = join(__dirname, '../renderer')
  protocol.handle('nova', (request) => {
    const { pathname } = new URL(request.url)
    let path = decodeURIComponent(pathname)
    if (path === '/' || path === '') path = '/index.html'
    // 防路径穿越：normalize 后必须仍位于构建产物目录内
    const filePath = normalize(join(RENDERER_ROOT, normalize(path)))
    if (!filePath.startsWith(RENDERER_ROOT)) {
      return new Response('Forbidden', { status: 403 })
    }
    return net.fetch(pathToFileURL(filePath).toString())
  })

  // Keep the legacy ping handler for backwards compatibility
  ipcMain.on('ping', () => console.log('pong'))

  /**
   * 主题同源（G6）。
   *
   * 应用主题走渲染层的 `.dark` 类（localStorage nova_theme），而标题栏叠层的
   * 底色 / 字体色是主进程给的原生值 —— 这是两套互不知情的系统。渲染层每次切
   * 主题（含启动时回报一次）都要告诉主进程，否则会出现深色界面配浅色标题栏。
   *
   * themeSource 同时驱动系统控件（滚动条、右键菜单、原生对话框）的亮暗，
   * 设 'system' 时由 Electron 自己跟随操作系统。
   */
  ipcMain.handle('theme:set', (_event, theme: unknown) => {
    nativeTheme.themeSource =
      theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system'
  })

  // 系统亮暗变化（themeSource 为 'system' 时）或渲染层改主题后都会触发，
  // 统一在这里把叠层重新上色。
  nativeTheme.on('updated', () => {
    for (const win of BrowserWindow.getAllWindows()) {
      // 兜底帧色必须跟着主题走：材质丢失时露出的正是它，不同步会出现
      // 「深色界面 + 浅色兜底」的错配。
      if (typeof win.setBackgroundColor === 'function') {
        win.setBackgroundColor(windowBackground())
      }
      applyTitleBarOverlay(win)
    }
  })

  // 不挂应用菜单栏；编辑类快捷键（复制/粘贴/全选）仍由 Chromium 内建处理。
  Menu.setApplicationMenu(null)

  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
