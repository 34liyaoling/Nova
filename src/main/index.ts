import { app, shell, BrowserWindow, Menu, ipcMain } from 'electron'
import { appendFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { registerFileHandlers } from './ipc/fileHandlers'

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
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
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
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  // Set app user model id for Windows notifications/taskbar
  electronApp.setAppUserModelId('com.electron.nova')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // Register all file-system and command IPC handlers BEFORE the window
  // is created, so they are available as soon as the renderer loads.
  registerFileHandlers()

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
