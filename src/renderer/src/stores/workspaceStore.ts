import { create } from 'zustand'
import { getSystems } from '@/services/agent'
import { getModels } from '@/services/models'
import type {
  AgentSystem,
  ModelInfo,
  ModelsResponse,
  ToolDefinition,
} from '@shared/types'
import { STORAGE_KEYS, DEFAULTS, CODING_TOOLS } from '@/utils/constants'

export type SandboxLevel = 'readonly' | 'standard' | 'full'
export type Theme = 'light' | 'dark' | 'system'

export interface WorkspaceState {
  systems: AgentSystem[]
  currentSystemCode: string
  currentSystem: AgentSystem | null
  isLoadingSystems: boolean
  models: ModelInfo[]
  selectedModel: string
  isLoadingModels: boolean
  projectPath: string | null
  sandboxLevel: SandboxLevel
  theme: Theme

  loadSystems: () => Promise<void>
  loadModels: () => Promise<void>
  setSystem: (code: string) => void
  setModel: (model: string) => void
  setProjectPath: (path: string, opts?: { syncToMain?: boolean }) => void
  setSandboxLevel: (level: SandboxLevel) => void
  setTheme: (theme: Theme) => void
  getToolsForCurrentSystem: () => ToolDefinition[]
}

function getInitialSystemCode(): string {
  if (typeof window === 'undefined') return 'default'
  return localStorage.getItem(STORAGE_KEYS.SELECTED_WORKSPACE) || 'default'
}

function getInitialModel(): string {
  if (typeof window === 'undefined') return DEFAULTS.MODEL
  return localStorage.getItem(STORAGE_KEYS.SELECTED_MODEL) || DEFAULTS.MODEL
}

function getInitialProjectPath(): string | null {
  // 不再从 localStorage 恢复上次的项目文件夹：启动默认空（"选择文件夹（可选）"），
  // 避免无意中把沙箱绑定到记忆的旧目录。用户本次选择后会写入 localStorage 以便进程内保持。
  return null
}

function getInitialSandboxLevel(): SandboxLevel {
  if (typeof window === 'undefined') return 'standard'
  const stored = localStorage.getItem(STORAGE_KEYS.SANDBOX_LEVEL)
  return stored === 'readonly' || stored === 'full' ? stored : 'standard'
}

function getInitialTheme(): Theme {
  if (typeof window === 'undefined') return DEFAULTS.THEME
  const stored = localStorage.getItem(STORAGE_KEYS.THEME)
  return stored === 'dark' ? 'dark' : stored === 'system' ? 'system' : 'light'
}

// system 主题的媒体监听器（跟随系统亮暗变化）
let mediaListener: ((e: MediaQueryListEvent) => void) | null = null

interface WithMqlMatch {
  matches?: boolean
}

function applyTheme(theme: Theme): void {
  const root = document.documentElement
  const mql = window.matchMedia?.('(prefers-color-scheme: dark)')
  if (theme === 'system') {
    root.classList.toggle('dark', (mql as WithMqlMatch)?.matches ?? false)
    if (mediaListener) {
      mql?.removeEventListener?.('change', mediaListener)
      mediaListener = null
    }
    mediaListener = () => root.classList.toggle('dark', (mql as WithMqlMatch).matches ?? false)
    mql?.addEventListener?.('change', mediaListener)
  } else {
    if (mediaListener) {
      mql?.removeEventListener?.('change', mediaListener)
      mediaListener = null
    }
    root.classList.toggle('dark', theme === 'dark')
  }
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  systems: [],
  currentSystemCode: getInitialSystemCode(),
  currentSystem: null,
  isLoadingSystems: false,
  models: [],
  selectedModel: getInitialModel(),
  isLoadingModels: false,
  projectPath: getInitialProjectPath(),
  sandboxLevel: getInitialSandboxLevel(),
  theme: getInitialTheme(),

  loadSystems: async () => {
    set({ isLoadingSystems: true })
    try {
      const systems = await getSystems()
      const code = get().currentSystemCode
      const currentSystem =
        systems.find((s: AgentSystem) => s.code === code) ?? systems[0] ?? null
      const resolvedCode = currentSystem?.code ?? code
      set({
        systems,
        currentSystem,
        currentSystemCode: resolvedCode,
        isLoadingSystems: false,
      })
      localStorage.setItem(STORAGE_KEYS.SELECTED_WORKSPACE, resolvedCode)
    } catch {
      set({ isLoadingSystems: false })
    }
  },

  loadModels: async () => {
    set({ isLoadingModels: true })
    try {
      const response: ModelsResponse = await getModels()
      const currentSelected = get().selectedModel
      const hasValidSelection = response.models.some(
        (m: ModelInfo) => m.id === currentSelected
      )
      const selectedModel = hasValidSelection
        ? currentSelected
        : response.default
      set({
        models: response.models,
        selectedModel,
        isLoadingModels: false,
      })
      localStorage.setItem(STORAGE_KEYS.SELECTED_MODEL, selectedModel)
    } catch {
      set({ isLoadingModels: false })
    }
  },

  setSystem: (code) => {
    const systems = get().systems
    const currentSystem = systems.find((s: AgentSystem) => s.code === code) ?? null
    set({ currentSystemCode: code, currentSystem })
    localStorage.setItem(STORAGE_KEYS.SELECTED_WORKSPACE, code)
  },

  setModel: (model) => {
    set({ selectedModel: model })
    localStorage.setItem(STORAGE_KEYS.SELECTED_MODEL, model)
  },

  setProjectPath: (path, opts) => {
    const syncToMain = opts?.syncToMain ?? true
    set({ projectPath: path })
    localStorage.setItem(STORAGE_KEYS.PROJECT_PATH, path)
    // Keep the main process sandbox root in sync so path-scope checks use the
    // same project the renderer thinks is active. Best-effort: ignore errors.
    if (syncToMain && window.nova?.isElectron) {
      window.nova
        .setProjectPath(path)
        .then((res) => {
          // If main rejected the path silently, mirror what main agreed to.
          if (res.projectPath !== path) {
            set({ projectPath: res.projectPath })
            localStorage.setItem(STORAGE_KEYS.PROJECT_PATH, res.projectPath ?? '')
          }
        })
        .catch(() => {})
    }
  },

  setSandboxLevel: (level) => {
    set({ sandboxLevel: level })
    localStorage.setItem(STORAGE_KEYS.SANDBOX_LEVEL, level)
    if (window.nova?.isElectron) {
      window.nova.setSandboxPermission(level).catch(() => {})
    }
  },

  setTheme: (theme) => {
    localStorage.setItem(STORAGE_KEYS.THEME, theme)
    applyTheme(theme)
    set({ theme })
  },

  getToolsForCurrentSystem: (): ToolDefinition[] => {
    const { currentSystemCode } = get()
    if (currentSystemCode === 'coding') {
      return CODING_TOOLS as ToolDefinition[]
    }
    return []
  },
}))
