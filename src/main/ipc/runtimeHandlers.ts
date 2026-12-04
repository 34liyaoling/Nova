/**
 * 运行时（Python）通道 —— 探测、安装进度、偏好、目录打开。
 *
 * <p>从 `ipc/fileHandlers.ts` 的 `registerFileHandlers` 里摘出：它们的实现全在
 * `main/runtimes/` 下，这里只是通道注册，和「文件工具执行」没有共同边界。</p>
 */
import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { getEnvBlock, invalidateEnvBlock } from '../runtimes/envBlock'
import { installPython } from '../runtimes/install'
import {
  defaultRuntimesRoot,
  ensureRuntimesRoot,
  invalidateRuntimesRoot,
  runtimesRoot
} from '../runtimes/layout'
import { loadRuntimePrefs, updateRuntimePrefs } from '../runtimes/prefs'
import { invalidateProbe, probeAll } from '../runtimes/probe'

export function registerRuntimeHandlers(): void {
  // 运行时探测：同步纯 fs（5–15ms），不需要异步也不用超时。返回 probe 供设置页展示，
  // envBlock 供渲染层随消息上行。
  // force=true 时先失效缓存再探测：设置页「重新检测」按钮要用，
  // 否则用户刚装完 Python 点检测，看到的还是 5 分钟内的旧快照。
  ipcMain.handle(IPC_CHANNELS.RUNTIME_PROBE, (_event, force?: boolean) => {
    if (force) {
      invalidateProbe()
      invalidateEnvBlock()
    }
    const block = getEnvBlock()
    return {
      probe: probeAll(),
      envBlock: block.text,
      envHash: block.hash,
      rootPath: runtimesRoot()
    }
  })

  // 运行时偏好：自定义解释器路径 + 私有运行时存储位置
  ipcMain.handle(IPC_CHANNELS.RUNTIME_GET_PREFS, () => {
    const p = loadRuntimePrefs()
    return {
      rootDir: p.rootDir,
      overrides: p.overrides,
      // 默认根目录只读展示：让用户知道"恢复默认"会回到哪里
      defaultRootDir: defaultRuntimesRoot()
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.RUNTIME_SET_PREFS,
    (
      _event,
      patch: { rootDir?: string | null; overrides?: Record<string, string | null> }
    ) => {
      const next = updateRuntimePrefs(patch ?? {})
      // 三处缓存都要失效，缺一个就会出现"改了路径但行为没变"
      invalidateRuntimesRoot()
      invalidateProbe()
      invalidateEnvBlock()
      return { rootDir: next.rootDir, overrides: next.overrides, defaultRootDir: defaultRuntimesRoot() }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.RUNTIME_PICK_PATH,
    async (event, kind: 'exe' | 'dir', title?: string) => {
      const window = BrowserWindow.fromWebContents(event.sender)
      const result = await dialog.showOpenDialog(window ?? undefined!, {
        title: title ?? (kind === 'dir' ? '选择存储位置' : '选择可执行文件'),
        properties: kind === 'dir' ? ['openDirectory', 'createDirectory'] : ['openFile'],
        filters:
          kind === 'exe'
            ? process.platform === 'win32'
              ? [{ name: '可执行文件', extensions: ['exe', 'cmd', 'bat'] }, { name: '全部文件', extensions: ['*'] }]
              : [{ name: '全部文件', extensions: ['*'] }]
            : undefined
      })
      if (result.canceled || result.filePaths.length === 0) return { canceled: true, path: null }
      return { canceled: false, path: result.filePaths[0] }
    }
  )

  // 让用户在文件管理器里看到实际装在哪（比任何文字描述都可信）
  ipcMain.handle(IPC_CHANNELS.RUNTIME_OPEN_DIR, async () => {
    ensureRuntimesRoot()
    const err = await shell.openPath(runtimesRoot())
    return { ok: err === '', message: err }
  })

  // 安装进行中的回合：一个 webContents 同时只允许一个安装，避免两个 uv 进程互踩。
  const activeInstalls = new Map<number, AbortController>()

  ipcMain.handle(IPC_CHANNELS.RUNTIME_INSTALL, async (event) => {
    const id = event.sender.id
    if (activeInstalls.has(id)) {
      return { ok: false, code: 'LOCK_TIMEOUT', message: '安装已在进行中' }
    }
    const controller = new AbortController()
    activeInstalls.set(id, controller)
    try {
      return await installPython({
        signal: controller.signal,
        onProgress: (p) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.RUNTIME_INSTALL_PROGRESS, p)
          }
        }
      })
    } finally {
      activeInstalls.delete(id)
    }
  })

  ipcMain.handle(IPC_CHANNELS.RUNTIME_CANCEL_INSTALL, (event) => {
    activeInstalls.get(event.sender.id)?.abort()
    return { ok: true }
  })
}
