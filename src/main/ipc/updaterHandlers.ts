import { UPDATE_CHANNELS } from '../../shared/ipcChannels'
import { ipcMain } from 'electron'
import {
  manualCheck,
  manualDownload,
  installNow,
  dismissVersion,
  unignoreVersion,
  clearError,
  getStatusSnapshot,
  markAnnouncementSeen
} from '../updater'

// 频道名统一放在 shared/ipcChannels.ts（preload 也要用），这里只做原样转发：
// 既有 `import { UPDATE_CHANNELS } from './ipc/updaterHandlers'` 全部保持可用。
export { UPDATE_CHANNELS }

/**
 * 注册更新相关 IPC（设计 §4.2）。
 *
 * 状态推送走 STATUS 事件流（主进程 → 渲染层）；渲染层挂载时先调 GET_STATUS
 * 对齐一次快照，再订阅事件，避免错过窗口创建前的状态。
 */
export function registerUpdaterHandlers(): void {
  ipcMain.handle(UPDATE_CHANNELS.CHECK, () => {
    manualCheck()
  })
  ipcMain.handle(UPDATE_CHANNELS.DOWNLOAD, () => {
    manualDownload()
  })
  ipcMain.handle(UPDATE_CHANNELS.INSTALL, () => {
    installNow()
  })
  ipcMain.handle(UPDATE_CHANNELS.DISMISS, (_event, version: unknown) => {
    if (typeof version === 'string') dismissVersion(version)
  })
  ipcMain.handle(UPDATE_CHANNELS.UNIGNORE, () => {
    unignoreVersion()
  })
  ipcMain.handle(UPDATE_CHANNELS.CLEAR_ERROR, () => {
    clearError()
  })
  ipcMain.handle(UPDATE_CHANNELS.SEEN_ANNOUNCEMENT, (_event, id: unknown) => {
    if (typeof id === 'string') markAnnouncementSeen(id)
  })
  ipcMain.handle(UPDATE_CHANNELS.GET_STATUS, () => getStatusSnapshot())
}
