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

// ---------------------------------------------------------------------------
// IPC channel names (kept in sync with src/preload/index.ts)
// ---------------------------------------------------------------------------

export const UPDATE_CHANNELS = {
  /** 渲染层 → 主进程：手动触发一次检查。 */
  CHECK: 'updater:check',
  /** 渲染层 → 主进程：开始下载（available 态有效；强制更新由主进程自动下载）。 */
  DOWNLOAD: 'updater:download',
  /** 渲染层 → 主进程：退出并安装（仅 downloaded 态有效）。 */
  INSTALL: 'updater:install',
  /** 渲染层 → 主进程：忽略此版本（仅可选更新生效，持久化到 userData）。 */
  DISMISS: 'updater:dismiss',
  /** 渲染层 → 主进程：取消忽略（恢复提醒，清掉 userData 里的 ignoredVersion）。 */
  UNIGNORE: 'updater:unignore',
  /** 渲染层 → 主进程：关闭失败提示（把 error 收敛回 idle）。 */
  CLEAR_ERROR: 'updater:clear-error',
  /** 渲染层 → 主进程：公告已展示（按 id 去重）。 */
  SEEN_ANNOUNCEMENT: 'updater:seen-announcement',
  /** 渲染层 → 主进程：取当前状态快照（挂载时对齐，不依赖事件回放）。 */
  GET_STATUS: 'updater:get-status',
  /** 主进程 → 渲染层：状态机事件流（UpdateStatus）。 */
  STATUS: 'updater:status'
} as const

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
