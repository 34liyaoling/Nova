import { ElectronAPI } from '@electron-toolkit/preload'
import { ToolExecutionResult, FileChangeSummary } from '../shared/types'

interface NovaAPI {
  isElectron: boolean
  /** process.platform 的值：'darwin' | 'win32' | 'linux' | … */
  platform: string
  /** 窗口是否启用了 Mica 系统背景材质（仅 Win11 22H2+ 为 true） */
  mica: boolean
  readFile(path: string, conversationId?: number): Promise<ToolExecutionResult>
  writeFile(
    path: string,
    content: string,
    conversationId?: number
  ): Promise<ToolExecutionResult>
  editFile(
    path: string,
    oldText: string,
    newText: string,
    conversationId?: number
  ): Promise<ToolExecutionResult>
  runCommand(
    command: string,
    cwd?: string,
    conversationId?: number
  ): Promise<ToolExecutionResult>
  listDirectory(path: string, conversationId?: number): Promise<ToolExecutionResult>
  selectFolder(): Promise<{ canceled: boolean; path?: string }>
  setProjectPath(
    path: string | null
  ): Promise<{ ok: boolean; projectPath: string | null; error?: string }>
  setSandboxPermission(
    level: 'readonly' | 'standard' | 'full'
  ): Promise<{ ok: boolean; permission: 'readonly' | 'standard' | 'full' }>
  setSessionWorkspace(
    conversationId: number
  ): Promise<{ ok: boolean; path: string | null; created: boolean; error?: string }>
  getFileChanges(conversationId: number): Promise<FileChangeSummary>
  setNativeTheme(theme: 'light' | 'dark' | 'system'): Promise<void>
  tokenStore: TokenStore
}

interface TokenStore {
  getAccess(): Promise<string | null>
  setAccess(token: string | null): Promise<void>
  getRefresh(): Promise<string | null>
  setRefresh(token: string | null): Promise<void>
  clear(): Promise<void>
}

// Legacy API kept for backwards compatibility
interface LegacyApi {
  ping: () => void
}

declare global {
  interface Window {
    electron: ElectronAPI
    nova: NovaAPI
    api: LegacyApi
  }
}
