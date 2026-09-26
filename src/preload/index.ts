import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { ToolExecutionResult, FileChangeSummary } from '../shared/types'

/**
 * Nova API exposed to the renderer via contextBridge.
 * All methods call ipcRenderer.invoke() which maps to ipcMain.handle()
 * handlers registered in src/main/ipc/fileHandlers.ts.
 */
const nova = {
  isElectron: true,

  readFile: (path: string): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke('tool:read-file', path),

  writeFile: (path: string, content: string): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke('tool:write-file', path, content),

  editFile: (
    path: string,
    oldText: string,
    newText: string
  ): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke('tool:edit-file', path, oldText, newText),

  runCommand: (command: string, cwd?: string): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke('tool:run-command', command, cwd),

  listDirectory: (path: string): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke('tool:list-directory', path),

  selectFolder: (): Promise<{ canceled: boolean; path?: string }> =>
    ipcRenderer.invoke('dialog:select-folder'),

  setProjectPath: (
    path: string | null
  ): Promise<{ ok: boolean; projectPath: string | null }> =>
    ipcRenderer.invoke('sandbox:set-project', path),

  setSandboxPermission: (
    level: 'readonly' | 'standard' | 'full'
  ): Promise<{ ok: boolean; permission: 'readonly' | 'standard' | 'full' }> =>
    ipcRenderer.invoke('sandbox:set-permission', level),

  setSessionWorkspace: (
    conversationId: number
  ): Promise<{ ok: boolean; path: string | null; created: boolean; error?: string }> =>
    ipcRenderer.invoke('sandbox:set-session-workspace', conversationId),

  getFileChanges: (conversationId: number): Promise<FileChangeSummary> =>
    ipcRenderer.invoke('tracking:get-file-changes', conversationId),

  // Bearer token 安全存储（主进程 safeStorage 加密），renderer 通过 IPC 存取
  tokenStore: {
    getAccess: (): Promise<string | null> => ipcRenderer.invoke('token:get-access'),
    setAccess: (token: string | null): Promise<void> => ipcRenderer.invoke('token:set-access', token),
    getRefresh: (): Promise<string | null> => ipcRenderer.invoke('token:get-refresh'),
    setRefresh: (token: string | null): Promise<void> => ipcRenderer.invoke('token:set-refresh', token),
    clear: (): Promise<void> => ipcRenderer.invoke('token:clear')
  }
}

// Legacy API kept for backwards compatibility
const legacyApi = {
  ping: (): void => ipcRenderer.send('ping')
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('nova', nova)
    contextBridge.exposeInMainWorld('api', legacyApi)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.nova = nova
  // @ts-ignore (define in dts)
  window.api = legacyApi
}
