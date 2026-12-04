import { IPC_CHANNELS } from '../shared/ipcChannels'
import {
  app,
  shell,
  BrowserWindow,
  Menu,
  ipcMain,
  nativeTheme,
  protocol,
  net,
  session
} from 'electron'
import { join, normalize, relative, isAbsolute } from 'path'
import { release } from 'os'
import { pathToFileURL } from 'url'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { crashLog } from './log'
import { launchMode } from './runtime/launchMode'
import {
  registerFileHandlers,
  killAllRunningCommands,
  flushAllFileChanges,
  setMcpActionDescriber,
  setMcpTrustSyncer
} from './ipc/fileHandlers'
import { cancelConfirmsFor } from './sandbox/confirm'
import { registerImageHandlers } from './ipc/imageHandlers'
import { registerSkillHandlers } from './ipc/skillHandlers'
import { registerMemoryHandlers } from './ipc/memoryHandlers'
import { registerPluginHandlers } from './ipc/pluginHandlers'
import { ensureDeviceLayout, binaryCacheRoot } from './paths/novaPaths'
import { pruneBinaryCache } from './plugins/binaries'
import { isAllowedExternalUrl } from './security/externalUrl'
import { registerMcpHandlers } from './ipc/mcpHandlers'
import { mcpManager } from './mcp/McpManager'
import { registerTokenStoreHandlers } from './tokenStore'
import { registerWebLoginHandlers } from './webLogin'
import { registerCheckoutHandlers } from './checkout'
import { registerUpdaterHandlers } from './ipc/updaterHandlers'
import { applyPermissionPolicy, originOf } from './permissionPolicy'
import { initUpdater } from './updater'

// 注册 nova:// 自定义协议（必须在 app ready 之前调用）：
// standard 使渲染进程获得确定性的 Origin（nova://renderer），替代 file:// 的
// null Origin，让后端 CORS 白名单可以精确指认桌面端，而不是模糊的 null。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'nova',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  }
])

// Catch uncaught errors in the main process so a failure doesn't silently
// kill electron-vite dev without a trace.
process.on('uncaughtException', (err) => {
  crashLog(`[uncaughtException] ${err?.stack ?? err}`)
})
process.on('unhandledRejection', (reason) => {
  crashLog(`[unhandledRejection] ${String(reason)}`)
})

// ── 硬件加速兜底（必须早于 app ready）─────────────────────────────────────
// 远程桌面环境（ToDesk / GameViewer 等虚拟显示适配器）下，Electron 的 GPU 进程会
// 反复崩溃并重启：日志表现是 `GPU process exited unexpectedly: exit_code=5` 连续若干次
// 后 `GPU process isn't usable. Goodbye.`，应用直接起不来，且每次都把
// GPUPersistentCache 目录留在「被占用」状态，看起来像文件锁问题、其实是崩溃风暴。
// 设 NOVA_DISABLE_GPU=1 强制走软件渲染即可正常启动，仅影响本机调试。
if (process.env['NOVA_DISABLE_GPU'] === '1') {
  app.disableHardwareAcceleration()
  // 只调 disableHardwareAcceleration 不够：GPU 进程照样会被拉起去建 viz 缓存目录，
  // 在远程会话里仍然 exit_code=5。三个开关叠加才真正退回纯软件渲染。
  app.commandLine.appendSwitch('disable-gpu')
  app.commandLine.appendSwitch('disable-gpu-compositing')
  app.commandLine.appendSwitch('disable-gpu-sandbox')
}

// ── 开发态使用独立 userData（必须早于单实例锁与任何 getPath('userData')）────
// 安装版与 dev 版的 userData 都落在 %APPDATA%\nova（由 package.json 的 name 决定），
// 于是两者共用同一把单实例锁：先开 dev 版，再去点桌面快捷方式，安装版
// requestSingleInstanceLock() 返回 false 直接 app.quit()，用户看到的是「点了没反应」。
// 改用独立目录后两者可同时运行，顺带把登录态/token/缓存隔离（dev 的脏数据不会写进
// 正式版），GPU 缓存目录也不再互相争抢（曾报「另一个程序正在使用此文件」）。
// 判据统一走 launchMode.isDevServer（见 runtime/launchMode.ts）：Electron 44 下
// app.isPackaged 在未打包运行时也返回 true，不能作为 dev 判据（见项目记忆
// 2026-10-09 的 Failed to fetch 事故）。
if (launchMode.isDevServer) {
  app.setPath('userData', join(app.getPath('appData'), 'nova-dev'))
}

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

/**
 * 开发环境的窗口 / 任务栏图标。
 *
 * 打包产物不需要它：Windows 上图标由 electron-builder 从 build/icon.png 生成并
 * 内嵌进 exe，系统直接读 exe 资源；只有 `electron-vite dev` 跑的是 electron.exe，
 * 用的是 Electron 默认图标，才需要在这里显式指定。
 *
 * 路径取 app.getAppPath()（dev 下即项目根），build/ 是 buildResources 目录、
 * 不会被打进 asar，因此只在 dev 分支引用。
 */
const DEV_ICON = join(app.getAppPath(), 'build', 'icon.png')

/**
 * dev 版窗口标题。与安装版同开时，任务栏与 Alt+Tab 靠它区分两个窗口。
 * 只在 dev 分支使用（判据同 DEV_ICON：`ELECTRON_RENDERER_URL` 是否存在）。
 * 渲染层右下角还有一枚 DEV 角标（见 App.tsx），两者互为补充：
 * 标题栏是 hidden 的，界面上看不到这段文字。
 */
const DEV_WINDOW_TITLE = 'Nova [DEV] - AI 桌面助手'

/** 关窗确认的超时上限：渲染层无响应时放行关闭，绝不卡死用户。 */
const QUIT_CONFIRM_TIMEOUT_MS = 5000

/**
 * 关窗确认流程的放行回调（close 拦截期间挂起，由 app:quit / app:cancel-quit /
 * 存活信号兜底触发）。模块级单值：当前只有一个窗口，且同一时刻只会有一个待确认的关闭。
 */
let pendingCloseFinish: ((allow: boolean) => void) | null = null

/**
 * 「ACK 之前」的无响应兜底定时器：只覆盖**渲染层根本没接住询问**（崩溃 / 卡死到
 * 连 app:confirm-quit 都没收到）这一段。到点放行关闭 —— 此时没有任何用户决策可言。
 *
 * 它**不是**「用户想太久」的替代：渲染层一旦 ACK（= 已把确认框摆出来，接下来归用户
 * 决定），这个定时器立刻撤掉，不再由主进程替用户决定。
 */
let pendingCloseTimer: NodeJS.Timeout | null = null

/**
 * 渲染层 ACK 处理器（渲染层回报「已接住询问、确认框已显示」时调用）。
 * 置空即表示当前没有待确认的关闭。
 */
let pendingCloseAckHandler: (() => void) | null = null

/**
 * ACK 之后挂上的**存活信号**监听撤销器。
 *
 * 为什么撤掉超时后还要单挂这个：ACK 之后进入「等用户决定」，此时若渲染层在用户点按钮
 * 前崩溃/卡死，就没人会再调 app:quit 或 app:cancel-quit，而这个窗口被
 * `pendingCloseFinish` 挡着连第二次 close 都关不掉 → 必须由主进程从存活信号收敛。
 */
let pendingCloseLivenessOff: (() => void) | null = null

/** 已走完确认流程、允许真正关闭（防止 close 事件里递归触发确认）。 */
let quitting = false

/**
 * 渲染层自身的来源：dev 为 dev server 来源，打包后为 `nova://renderer`。
 *
 * <p>不要用 `new URL(url).origin` —— 自定义协议的 origin 恒为字符串 "null"，
 * 与 'nova://renderer' 永不相等。统一走 `originOf()`（protocol//host）。
 */
function rendererOrigin(): string {
  const dev = launchMode.isDevServer ? process.env['ELECTRON_RENDERER_URL'] : undefined
  if (dev) {
    const origin = originOf(dev)
    if (origin) return origin
  }
  return 'nova://renderer'
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'Nova - AI Assistant',
    show: false,
    autoHideMenuBar: true,
    // dev 判据同下方 loadURL：统一走 launchMode.isDevServer，不用 is.dev
    // （本机 Electron 44.5.1 未打包运行时 app.isPackaged 会误返回 true，使 is.dev 恒为 false，
    //   这里就会漏设 dev 图标 → 任务栏回落成 Electron 默认图标）
    ...(launchMode.isDevServer ? { icon: DEV_ICON } : {}),
    // 窗口底：Mica 可用时交给系统材质，同时保留一层不透明的主题帧色。
    //
    // 这层帧色不是为了兜「材质丢失」—— 那是 Electron 33 的 electron#45456（最大化后
    // 丢失 backgroundMaterial，使渲染层刻意让开的透明区域合成为纯黑），34 起上游已修复，
    // 本项目也已升到 44。保留它是为了**启动瞬间不白闪**：窗口在材质生效、页面首帧画出
    // 之前就已存在，那段空档露出的正是它。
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
      // 开发者工具只对开发运行期开放（electron-vite dev 会注入 ELECTRON_RENDERER_URL）。
      // 打包版一律关闭：菜单里不再有入口，Ctrl+Shift+I / F12 这些 Chromium 快捷键
      // 也随之失效 —— 普通用户打开 DevTools 只会看到一堆内部请求与状态，帮不上忙。
      // 排障后门：NOVA_DEVTOOLS=1 启动可临时放开（现场支持用，不作常规入口）。
      devTools: launchMode.isDevServer || process.env['NOVA_DEVTOOLS'] === '1',
      // 把「Mica 是否真的生效」传给 preload（再经 contextBridge 给渲染层）。
      // 渲染层不能按「是不是 Windows」来判断：Win10 上材质是静默无效的，
      // 按平台分支会把侧栏底色一起弄丢。preload 用 process.argv 读取。
      additionalArguments: MICA_ENABLED ? ['--nova-mica'] : []
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  // ── dev 版窗口标题带 [DEV]（与安装版同开时必须能区分）───────────────────
  // titleBarStyle 是 hidden，界面里看不到标题文字，但**任务栏悬停与 Alt+Tab 读的是它**，
  // 这是不占用界面空间就能分清两个窗口的最省事办法。
  // 注意渲染页的 <title> 加载后会覆盖窗口标题，所以必须拦 page-title-updated 再自己设，
  // 只在创建时传 title 是会被冲掉的。
  if (launchMode.isDevServer) {
    mainWindow.on('page-title-updated', (event) => {
      event.preventDefault()
      mainWindow.setTitle(DEV_WINDOW_TITLE)
    })
    mainWindow.setTitle(DEV_WINDOW_TITLE)
  }

  // 关窗确认（取消链路的一环）：有任务在跑时先问过用户再关。
  //
  // 为什么不在主进程直接判「有没有任务」：运行态活在渲染层
  // （chatStore.runs[convId]），主进程无从知晓；且确认框要跟随应用
  // 主题，用渲染层 UI 而非原生 dialog。
  //
  // 时序：close → preventDefault → 问渲染层（app:confirm-quit）→
  //   · 渲染层零任务 → 直接调 app:quit 放行；
  //   · 渲染层有任务 → 摆出确认框并回报 app:quit-ack（撤掉 ACK 前的兜底，进入等用户决定）
  //     → 用户确认 → 逐会话 cancelStream（杀本地工具 + 后端落库 interrupted）→ app:quit；
  //   · 用户点「取消」→ 调 app:cancel-quit，撤掉本次关闭，窗口留着；
  //   · 渲染层崩溃 / 卡死 → 由兜底收敛：ACK 前靠 5s 定时器，ACK 后靠存活信号
  //     （render-process-gone / unresponsive）。两者都是「渲染层无响应」的判据，
  //     **不是**「用户想太久」——用户一旦接住询问，等多久都由用户说了算。
  mainWindow.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    // 一次询问只挂一套状态：重复 close（连点标题栏关闭等）不再叠问。
    if (pendingCloseFinish) return
    const finish = (allow: boolean): void => {
      if (pendingCloseTimer) {
        clearTimeout(pendingCloseTimer)
        pendingCloseTimer = null
      }
      pendingCloseLivenessOff?.()
      pendingCloseLivenessOff = null
      pendingCloseAckHandler = null
      pendingCloseFinish = null
      if (allow) {
        quitting = true
        mainWindow.close()
      }
    }
    pendingCloseFinish = finish
    // ACK：撤掉「没接住询问」的兜底，改挂存活信号兜「用户决策前渲染层挂掉」。
    pendingCloseAckHandler = () => {
      if (pendingCloseTimer) {
        clearTimeout(pendingCloseTimer)
        pendingCloseTimer = null
      }
      const releaseOnDeath = (): void => finish(true)
      const releaseOnHang = (): void => finish(true)
      mainWindow.webContents.once('render-process-gone', releaseOnDeath)
      mainWindow.webContents.on('unresponsive', releaseOnHang)
      pendingCloseLivenessOff = () => {
        mainWindow.webContents.removeListener('render-process-gone', releaseOnDeath)
        mainWindow.webContents.removeListener('unresponsive', releaseOnHang)
      }
    }
    mainWindow.webContents.send(IPC_CHANNELS.APP_CONFIRM_QUIT)
    pendingCloseTimer = setTimeout(() => finish(true), QUIT_CONFIRM_TIMEOUT_MS)
  })

  // 叠层按钮由系统绘制，但其底色/字体色是应用给的静态值，不会自己跟随主题，
  // 因此窗口重建时要重新上一次色。
  applyTitleBarOverlay(mainWindow)

  // 刻意**不**监听 maximize / unmaximize / restore / enter-full-screen / leave-full-screen。
  //
  // 此前这里有个 reapplyChrome，在窗口状态变化时重发一次 Mica 材质与叠层配色 —— 那是给
  // Electron 33 的 electron#45456（最大化后丢失 backgroundMaterial）打的补丁。本项目已升到
  // 44，该 bug 由上游修复；而叠层配色只跟主题走、与窗口状态无关，所以状态变化时不再需要任何
  // 重下发（主题变化由下面的 nativeTheme 'updated' 覆盖）。
  //
  // 若日后出现「退出全屏后右上角原生按钮底色与主题不一致」，说明系统确实会重置 WCO 颜色，
  // 那时再把 applyTitleBarOverlay 挂到这几个事件上即可。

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

  // 顶层导航白名单：setWindowOpenHandler 只管 window.open/带 target 的新窗口，
  // location.href 赋值等页内导航不经过它。主窗口一旦被整体导航到外部站点，
  // 外部页面同样持有 preload 桥（文件工具/命令/token），因此只允许留在应用
  // 自身来源内：dev 下放行 dev server 同源，生产下放行 nova://renderer。
  const allowedNavigationOrigin = rendererOrigin()
  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    // 用 originOf 而不是 URL.origin：后者对 nova:// 这类协议恒为 "null"，
    // 会把同源导航也判成外源（白名单形同“拦下一切”）。
    const navigationOrigin = originOf(navigationUrl)
    if (navigationOrigin && navigationOrigin === allowedNavigationOrigin) return
    event.preventDefault()
    crashLog(`[will-navigate-blocked] ${navigationUrl}`)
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
      // 渲染层已死：没人再触发取消链路，在跑的命令由主进程兜底收敛。
      killAllRunningCommands()
      // 待决的越界确认同样要收敛：否则那条工具调用会一直等到超时才失败，
      // 而用户已经看不到任何可操作的界面了。
      cancelConfirmsFor(mainWindow.webContents)
    }
  )
  mainWindow.webContents.on('unresponsive', () => {
    crashLog('[renderer-unresponsive]')
  })

  // dev 判据统一走 launchMode.isDevServer（ELECTRON_RENDERER_URL 仅由 electron-vite dev
  // 注入，打包产物永远没有）。不要叠加 is.dev（= !app.isPackaged）——本机 Electron 44.5.1
  // 在未打包运行时 app.isPackaged 会误返回 true，把 dev 也判成生产。
  const devServerUrl = launchMode.isDevServer ? process.env['ELECTRON_RENDERER_URL'] : undefined
  if (devServerUrl) {
    mainWindow.loadURL(devServerUrl)
  } else {
    // 生产：nova:// 协议加载渲染产物（Origin = nova://renderer），
    // API 走 Bearer token 直连云端
    mainWindow.loadURL('nova://renderer/index.html')
  }
}

/**
 * 顶栏「编辑 / 查看 / 帮助」下拉菜单的真实动作。
 *
 * 渲染层不持有窗口，动作一律经 IPC 落到「发起调用的那个 webContents」上：
 * 编辑命令作用于当前聚焦的输入控件（Chromium 内建），缩放 / 全屏 / 开发者工具
 * 作用于当前窗口。菜单上的快捷键标签只是展示，真正的键盘快捷键由渲染层注册。
 */

/** 每张 webContents 的缩放系数缓存：setZoomFactor 会在导航后重置，自己记一份才能连续步进。 */
const zoomFactors = new Map<number, number>()
const ZOOM_STEP = 0.1
const ZOOM_MIN = 0.5
const ZOOM_MAX = 2.0

function registerAppHandlers(): void {
  // 编辑命令：作用于该 webContents 内当前聚焦的输入控件。
  ipcMain.handle(IPC_CHANNELS.APP_EDIT_COMMAND, (event, command: unknown) => {
    const wc = event.sender
    switch (command) {
      case 'undo':
        wc.undo()
        break
      case 'redo':
        wc.redo()
        break
      case 'cut':
        wc.cut()
        break
      case 'copy':
        wc.copy()
        break
      case 'paste':
        wc.paste()
        break
    }
  })

  // 全屏切换：返回切换后的状态。
  ipcMain.handle(IPC_CHANNELS.APP_TOGGLE_FULLSCREEN, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return false
    const next = !win.isFullScreen()
    win.setFullScreen(next)
    return next
  })

  // 缩放：步进 0.1，夹在 0.5–2.0。返回新系数，供渲染层（如需要）展示。
  ipcMain.handle(IPC_CHANNELS.APP_ZOOM, (event, action: unknown) => {
    const wc = event.sender
    const current = zoomFactors.get(wc.id) ?? wc.getZoomFactor()
    let next = current
    if (action === 'in') next = current + ZOOM_STEP
    else if (action === 'out') next = current - ZOOM_STEP
    else if (action === 'reset') next = 1
    next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(next.toFixed(2))))
    zoomFactors.set(wc.id, next)
    wc.setZoomFactor(next)
    return next
  })

  // 在文件夹中打开日志。项目未单独设置日志路径（未调用 app.setAppLogsPath），
  // 因此回退到用户数据目录 —— 日志、缓存与配置均在其下，打开它是安全且始终存在的。
  ipcMain.handle(IPC_CHANNELS.APP_OPEN_LOGS, () => shell.openPath(app.getPath('userData')))

  // 打开外部链接：只放行 https + 白名单（归档域名与官方文档/站点）。
  // 白名单外的地址一律拒绝，避免把主进程当作任意协议/任意站点的跳板。
  ipcMain.handle(IPC_CHANNELS.SHELL_OPEN_EXTERNAL, async (_event, raw: unknown) => {
    if (!isAllowedExternalUrl(raw)) {
      return { ok: false, error: '不允许打开该链接' }
    }
    try {
      await shell.openExternal(String(raw).trim())
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // 在系统文件管理器中打开指定目录（侧栏分组菜单「打开文件位置」）。
  // shell.openPath 返回空串表示成功，否则是系统给的错误描述，原样回传给渲染层提示。
  ipcMain.handle(IPC_CHANNELS.APP_OPEN_PATH, (_event, target: unknown) => {
    if (typeof target !== 'string' || !target.trim()) return '路径无效'
    return shell.openPath(target)
  })

  // 关于：取应用版本号（package.json 的 version）。
  ipcMain.handle(IPC_CHANNELS.APP_GET_VERSION, () => app.getVersion())

  // 关窗确认的「放行」信号：渲染层把全部活跃回合取消完（cancelStream 会杀
  // 本地工具、让后端落库 interrupted）之后调用。无活跃任务时也会走到这里
  // —— 渲染层的确认流程对「零任务」是直接放行的。
  ipcMain.handle(IPC_CHANNELS.APP_QUIT, () => {
    pendingCloseFinish?.(true)
  })

  // 关窗确认的「已接住」信号：渲染层摆出确认框后调用。主进程据此撤掉 ACK 前的
  // 5s 兜底 —— 之后是「等用户决定」，不该由超时替用户决定。
  ipcMain.handle(IPC_CHANNELS.APP_QUIT_ACK, () => {
    pendingCloseAckHandler?.()
  })

  // 关窗确认被用户取消：撤掉本次待确认的关闭与兜底定时器，窗口留着。
  ipcMain.handle(IPC_CHANNELS.APP_CANCEL_QUIT, () => {
    pendingCloseFinish?.(false)
  })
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
  // 设备级目录（state/cache/logs）在登录前就建好；账号级目录等登录后由租户切换建。
  ensureDeviceLayout()
  // 二进制缓存按 LRU 做一次轻量清理（保留最近 64 份，正常使用不会被驱逐）。
  void pruneBinaryCache(binaryCacheRoot(), { maxEntries: 64 }).catch(() => undefined)
  registerFileHandlers()

  // MCP 与审批的接线放在组合根：两边的模块互相 import 会成环，这里两边都认识。
  // 画像：审批卡渲染前算 MCP 工具的风险结论；信任：变更后立刻重算暴露面。
  setMcpActionDescriber((req) => mcpManager.describeAction(req))
  setMcpTrustSyncer(() => mcpManager.onTrustChanged())
  registerImageHandlers()
  registerSkillHandlers()
  registerMemoryHandlers()
  registerPluginHandlers()
  registerMcpHandlers()
  registerTokenStoreHandlers()
  registerWebLoginHandlers()
  registerCheckoutHandlers()
  // 自动更新：仅注册 IPC（initUpdater 在窗口创建后调用，见 createWindow() 下方）
  registerUpdaterHandlers()
  // 顶栏菜单（编辑 / 查看 / 帮助）的真实动作。
  registerAppHandlers()

  // MCP：异步拉起配置里的本地 server（如 windows-mcp）。刻意不 await ——
  // 首次启动可能要装依赖，绝不能阻塞窗口创建；起不来则静默降级（工具不出现）。
  // 就绪后广播给渲染层：渲染层挂载时的重试窗口只有约 15s，首次装依赖常超过它，
  // 错过就整会话都拿不到 MCP 工具（工具清单会永远缺 mcp__*），必须由事件兜底。
  // 每个 server 就绪即广播（McpManager 按 server 增量发布暴露面），不再等全部就绪：
  // 慢 server 首次装依赖可占满 120s 握手窗口，那段窗口里已就绪的 server 的工具
  // 原本对模型不可见 —— 正是「MCP 进程在跑，工具清单里却没有 mcp__*」的一种成因。
  mcpManager.setToolsListener((info) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(IPC_CHANNELS.MCP_READY, info)
    }
  })
  void mcpManager
    .start()
    .catch((e) => console.warn('[mcp] 启动失败（已降级为空工具集）:', e))

  // 生产：nova:// 协议映射到构建产物目录，替代 file:// 加载渲染页面。
  // 这样渲染进程 Origin 是可指认的 nova://renderer，而非 null。
  const RENDERER_ROOT = join(__dirname, '../renderer')
  protocol.handle('nova', (request) => {
    const { pathname } = new URL(request.url)
    let path = decodeURIComponent(pathname)
    if (path === '/' || path === '') path = '/index.html'
    // 防路径穿越：normalize 后必须仍位于构建产物目录内
    const filePath = normalize(join(RENDERER_ROOT, normalize(path)))
    // 用 path.relative 判断，而非 startsWith —— 后者会误放行 renderer-evil 这类同前缀兄弟目录
    const rel = relative(RENDERER_ROOT, filePath)
    if (rel.startsWith('..') || isAbsolute(rel)) {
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
  ipcMain.handle(IPC_CHANNELS.THEME_SET, (_event, theme: unknown) => {
    nativeTheme.themeSource =
      theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system'
  })

  // 系统亮暗变化（themeSource 为 'system' 时）或渲染层改主题后都会触发，
  // 统一在这里把叠层重新上色。
  nativeTheme.on('updated', () => {
    for (const win of BrowserWindow.getAllWindows()) {
      // 帧色必须跟着主题走：它在启动空档与窗口缩放重绘的瞬间可见，不同步会出现
      // 「深色界面 + 浅色帧色」的错配。
      if (typeof win.setBackgroundColor === 'function') {
        win.setBackgroundColor(windowBackground())
      }
      applyTitleBarOverlay(win)
    }
  })

  // 不挂应用菜单栏；编辑类快捷键（复制/粘贴/全选）仍由 Chromium 内建处理。
  Menu.setApplicationMenu(null)

  // 权限默认拒绝（只白名单剪贴板写入）。挂在 defaultSession 上，主窗口与收银台一并覆盖。
  // 必须在任何窗口创建之前安装，否则首个页面加载期间的权限请求会按「全放行」处理。
  applyPermissionPolicy(session.defaultSession, rendererOrigin())

  createWindow()

  // 自动更新初始化：必须在 app ready + 窗口创建之后（事件才有监听者）；
  // 内部自带 app.isPackaged 守卫，dev 下是 no-op（联调用 forceDevUpdateConfig）。
  initUpdater()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// 退出时收敛 MCP 子进程，避免留下孤儿进程。
app.on('will-quit', () => {
  mcpManager.stop()
  // 兜底收敛命令进程：关窗确认流程之外的任何退出路径（超时放行、渲染层
  // 崩溃、app.quit 直调）都不能把在跑的 run_command 留成孤儿。
  killAllRunningCommands()
  // 同步刷盘文件变更追踪（防抖窗口内的最后一批写入必须落盘，
  // 否则重启后最近一轮的改动卡片会丢）。
  flushAllFileChanges()
})
