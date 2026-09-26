import { ElectronAPI } from '@electron-toolkit/preload'
import { ToolExecutionResult, FileChangeSummary } from '../shared/types'

interface NovaAPI {
  isElectron: boolean
  readFile(path: string): Promise<ToolExecutionResult>
  writeFile(path: string, content: string): Promise<ToolExecutionResult>
  editFile(path: string, oldText: string, newText: string): Promise<ToolExecutionResult>
  runCommand(command: string, cwd?: string): Promise<ToolExecutionResult>
  listDirectory(path: string): Promise<ToolExecutionResult>
  selectFolder(): Promise<{ canceled: boolean; path?: string }>
  setProjectPath(
    path: string | null
  ): Promise<{ ok: boolean; projectPath: string | null }>
  setSandboxPermission(
    level: 'readonly' | 'standard' | 'full'
  ): Promise<{ ok: boolean; permission: 'readonly' | 'standard' | 'full' }>
  setSessionWorkspace(
    conversationId: number
  ): Promise<{ ok: boolean; path: string | null; created: boolean; error?: string }>
  getFileChanges(conversationId: number): Promise<FileChangeSummary>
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
