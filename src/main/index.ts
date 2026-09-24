import { app, shell, BrowserWindow, Menu, ipcMain, protocol, net } from 'electron'
import { appendFile } from 'fs/promises'
import { join, normalize } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { registerFileHandlers } from './ipc/fileHandlers'
import { registerTokenStoreHandlers } from './tokenStore'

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

function createMenu(): Menu {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        {
          label: 'New Conversation',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            const windows = BrowserWindow.getAllWindows()
            if (windows.length > 0) {
              windows[0].webContents.send('menu:new-conversation')
            }
          }
        },
        { type: 'separator' },
        {
          label: 'Exit',
          accelerator: process.platform === 'darwin' ? 'Cmd+Q' : 'Ctrl+Q',
          click: () => {
            app.quit()
          }
        }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', label: 'Undo' },
        { role: 'redo', label: 'Redo' },
        { type: 'separator' },
        { role: 'cut', label: 'Cut' },
        { role: 'copy', label: 'Copy' },
        { role: 'paste', label: 'Paste' },
        { role: 'selectAll', label: 'Select All' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload', label: 'Reload' },
        { role: 'forceReload', label: 'Force Reload' },
        { role: 'toggleDevTools', label: 'Toggle Developer Tools' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Actual Size' },
        { role: 'zoomIn', label: 'Zoom In' },
        { role: 'zoomOut', label: 'Zoom Out' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Toggle Full Screen' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About Nova',
          click: () => {
            const windows = BrowserWindow.getAllWindows()
            if (windows.length > 0) {
              windows[0].webContents.send('menu:about')
            }
          }
        },
        {
          label: 'Documentation',
          click: () => {
            shell.openExternal('https://github.com/nova-ai/nova')
          }
        }
      ]
    }
  ]

  return Menu.buildFromTemplate(template)
}

/**
 * 生产环境不再起本地反代：改走 Bearer token（Authorization 头）直连云端，
 * token 由主进程 safeStorage 加密存储，渲染页用 file:// 加载即可。
 */

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'Nova - AI Assistant',
    show: false,
    autoHideMenuBar: false,
    // On macOS, use 'hiddenInset' so the traffic-light buttons are inset
    // and the custom title-bar drag region (CSS -webkit-app-region: drag)
    // in the renderer can take effect.
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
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
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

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

  // Set up the application menu
  Menu.setApplicationMenu(createMenu())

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
