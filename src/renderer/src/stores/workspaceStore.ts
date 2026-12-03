import { create } from 'zustand'
import { getSystems } from '@/services/system'
import { getModels } from '@/services/models'
import type {
  AgentSystem,
  ModelInfo,
  ModelsResponse,
  ToolDefinition,
} from '@shared/types'
import { STORAGE_KEYS, DEFAULTS, CLIENT_TOOLS, MEMORY_CLIENT_TOOL_NAMES } from '@/utils/constants'
import { readMemoryPrefs } from '@/stores/memoryStore'
import { getMcpToolDefs } from '@/services/mcp'
import { describeLoadError } from '@/services/api'

export type SandboxLevel = 'readonly' | 'standard' | 'full'
export type Theme = 'light' | 'dark' | 'system'

export interface WorkspaceState {
  systems: AgentSystem[]
  currentSystemCode: string
  isLoadingSystems: boolean
  /** 系统列表加载失败文案（网络/服务不可达）；null = 无错误。与「空列表」分离。 */
  systemsError: string | null
  models: ModelInfo[]
  selectedModel: string
  isLoadingModels: boolean
  /** 模型列表加载失败文案；null = 无错误。 */
  modelsError: string | null
  projectPath: string | null
  sandboxLevel: SandboxLevel
  theme: Theme
  /** 左侧任务栏是否折叠（本地偏好，localStorage 持久化）。 */
  sidebarCollapsed: boolean
  /**
   * 任务搜索弹窗是否打开。顶栏搜索按钮 / Ctrl+G 打开它。
   * 侧栏里那个常驻搜索框已移除 —— 搜索入口收敛到顶栏一个按钮（用户要求）。
   */
  searchOpen: boolean

  /**
   * 设置弹窗是否打开。放在 store 而不是 Sidebar 局部 state：
   * 聊天输入框底部的「权限设置…」入口也要能唤起它，并直接定位到权限分区。
   */
  settingsOpen: boolean
  /** 打开设置时要定位的分区 id（null = 默认分区）。 */
  settingsSection: string | null
  openSettings: (section?: string) => void
  closeSettings: () => void

  /**
   * 插件市场是否占据主画布。放在 store 里是因为它替换的是 App 的主内容区，
   * 侧栏入口和「切换会话 / 新建任务」都要能关掉它。
   */
  marketOpen: boolean
  openMarket: () => void
  closeMarket: () => void

  loadSystems: () => Promise<void>
  loadModels: () => Promise<void>
  /**
   * 按 id 就地替换单条模型条目（保存 / 恢复默认后刷新，避免全量 loadModels）。
   * 未命中时不改动列表。
   */
  replaceModel: (model: ModelInfo) => void
  setSystem: (code: string) => void
  /**
   * 确保会话有已绑定的执行根；显式 projectPath 在回合开始时重绑，null 改用自动目录。
   * 未指定路径时复用会话绑定。返回本次消息应下发的 projectPath。
   * 每次都问主进程，不在前端缓存，避免第二个会话复用第一个会话的目录。
   */
  ensureSessionWorkspace: (conversationId: number, projectPath?: string | null) => Promise<string | undefined>
  setModel: (model: string) => void
  /**
   * 设置/清空「用户手选的项目根」。自动分配的会话目录不写这里。
   * 返回主进程的校验结果：非法路径返回 ok:false，store 会回滚为主进程实际采用的根。
   */
  setProjectPath: (
    path: string,
    opts?: { syncToMain?: boolean }
  ) => Promise<{ ok: boolean; error?: string }>
  setSandboxLevel: (level: SandboxLevel) => void
  /** 以主进程返回的档位对齐本地 UI 态（启动恢复用）：不触发 IPC 推回。 */
  adoptSandboxLevel: (level: SandboxLevel) => void
  setTheme: (theme: Theme) => void
  /** 折叠 / 展开左侧任务栏，并持久化。 */
  toggleSidebar: () => void
  /**
   * 直接设定左侧任务栏的折叠态，**不写 localStorage**。
   *
   * 供「视口过窄时自动收拢」这类程序化调整使用（见 App.tsx）：窗口尺寸是临时
   * 状态，把它写进持久化偏好会导致下次以正常宽度启动时侧栏仍是收起的。
   * 用户手势请走 toggleSidebar。
   */
  setSidebarCollapsed: (collapsed: boolean) => void
  /** 打开任务搜索弹窗（顶栏搜索按钮与 Ctrl+G 共用入口）。 */
  openSearch: () => void
  /** 关闭任务搜索弹窗。 */
  closeSearch: () => void
  /**
   * 返回前端持有的全部客户端工具 schema，无条件上送后端。
   * 哪些工具最终可用由后端按系统白名单决定，前端不再按系统分叉。
   */
  getClientTools: () => ToolDefinition[]
  /**
   * 清空从后端拉取的工作区数据（系统列表 / 模型列表），登出或会话过期时调用。
   * 本地偏好（currentSystemCode / selectedModel / theme / sandboxLevel）保留。
   */
  reset: () => void
}

function getInitialSystemCode(): string {
  // 兜底必须是真实存在的系统 code：后端已物理删除 chat/analysis/default，只剩 coding。
  // 若沿用旧的 'default'，在系统列表拉取失败时会以不存在的 mode 发请求且拿不到工具。
  if (typeof window === 'undefined') return DEFAULTS.SYSTEM_CODE
  return localStorage.getItem(STORAGE_KEYS.SELECTED_WORKSPACE) || DEFAULTS.SYSTEM_CODE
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

function getInitialSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false
  return localStorage.getItem(STORAGE_KEYS.SIDEBAR_COLLAPSED) === '1'
}

// system 主题的媒体监听器（跟随系统亮暗变化）
let systemsGeneration = 0
let modelsGeneration = 0
let projectGeneration = 0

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
  isLoadingSystems: false,
  systemsError: null,
  models: [],
  selectedModel: getInitialModel(),
  isLoadingModels: false,
  modelsError: null,
  projectPath: getInitialProjectPath(),
  sandboxLevel: getInitialSandboxLevel(),
  theme: getInitialTheme(),
  sidebarCollapsed: getInitialSidebarCollapsed(),
  searchOpen: false,
  settingsOpen: false,
  settingsSection: null,
  marketOpen: false,

  reset: () => {
    ++systemsGeneration
    ++modelsGeneration
    ++projectGeneration
    set({
      systems: [],
      models: [],
      isLoadingSystems: false,
      isLoadingModels: false,
      systemsError: null,
      modelsError: null,
    })
  },

  loadSystems: async () => {
    const generation = ++systemsGeneration
    set({ isLoadingSystems: true, systemsError: null })
    try {
      const systems = await getSystems()
      if (generation !== systemsGeneration) return
      const code = get().currentSystemCode
      const resolvedCode =
        systems.find((s: AgentSystem) => s.code === code)?.code ??
        systems[0]?.code ??
        code
      set({
        systems,
        currentSystemCode: resolvedCode,
        isLoadingSystems: false,
        systemsError: null,
      })
      localStorage.setItem(STORAGE_KEYS.SELECTED_WORKSPACE, resolvedCode)
    } catch (err) {
      if (generation !== systemsGeneration) return
      set({
        isLoadingSystems: false,
        systemsError: describeLoadError(err, '工作区加载失败，请稍后重试'),
      })
    }
  },

  loadModels: async () => {
    const generation = ++modelsGeneration
    set({ isLoadingModels: true, modelsError: null })
    try {
      const response: ModelsResponse = await getModels()
      if (generation !== modelsGeneration) return
      // 防御后端结构异常：models 字段缺失或非数组时退化为空列表，避免 .some 抛错
      const list = Array.isArray(response?.models) ? response.models : []
      if (list.length === 0 && response) {
        console.warn('[workspaceStore] /api/models 返回结构异常，models 为空', response)
      }
      const currentSelected = get().selectedModel
      const hasValidSelection = list.some(
        (m: ModelInfo) => m.id === currentSelected
      )
      const selectedModel = hasValidSelection
        ? currentSelected
        : response.default
      set({
        models: list,
        selectedModel,
        isLoadingModels: false,
        modelsError: null,
      })
      localStorage.setItem(STORAGE_KEYS.SELECTED_MODEL, selectedModel)
    } catch (err) {
      if (generation !== modelsGeneration) return
      set({
        isLoadingModels: false,
        modelsError: describeLoadError(err, '模型列表加载失败，请稍后重试'),
      })
    }
  },

  setSystem: (code) => {
    set({ currentSystemCode: code })
    localStorage.setItem(STORAGE_KEYS.SELECTED_WORKSPACE, code)
  },

  replaceModel: (model) => {
    set((state) => ({
      models: state.models.map((m) => (m.id === model.id ? model : m)),
    }))
  },

  // 后端 system prompt 的工作目录注入取的是「请求里的 projectPath」而不是会话记录里的
  // （UnifiedStreamService 里 sysCtxReq.setProjectPath(request.getProjectPath())），
  // 所以每次发消息都必须带上，否则提示词会丢掉工作目录。三个发消息入口共用这一处。
  ensureSessionWorkspace: async (conversationId, projectPath) => {
    // 每次都向主进程要「本会话的有效根」：它可能来自用户手选，也可能是按会话分配的
    // 默认目录。前端不自作主张缓存，否则第二个会话会拿到第一个会话的目录。
    if (!window.nova?.isElectron) return undefined
    const ws = await window.nova.setSessionWorkspace(conversationId, projectPath)
    if (ws.ok && ws.path) return ws.path
    throw new Error(ws.error || '工作目录绑定失败')
  },

  setModel: (model) => {
    set({ selectedModel: model })
    localStorage.setItem(STORAGE_KEYS.SELECTED_MODEL, model)
  },

  setProjectPath: (path, opts) => {
    const generation = ++projectGeneration
    const syncToMain = opts?.syncToMain ?? true
    const next = path ? path : null
    set({ projectPath: next })
    localStorage.setItem(STORAGE_KEYS.PROJECT_PATH, next ?? '')
    if (!syncToMain || !window.nova?.isElectron) {
      return Promise.resolve({ ok: true })
    }
    // Keep the main process sandbox root in sync so path-scope checks use the
    // same project the renderer thinks is active. Main validates the path and
    // rejects broad/invalid roots; on rejection we mirror what main kept.
    return window.nova
      .setProjectPath(next)
      .then((res) => {
        if (generation === projectGeneration && res.projectPath !== next) {
          set({ projectPath: res.projectPath })
          localStorage.setItem(STORAGE_KEYS.PROJECT_PATH, res.projectPath ?? '')
        }
        return { ok: res.ok, error: res.error }
      })
      .catch((e: unknown) => ({
        ok: false,
        error: e instanceof Error ? e.message : String(e)
      }))
  },

  setSandboxLevel: (level) => {
    // 乐观更新：下拉要立刻有反馈。但**结束态一律以主进程为准**回写。
    set({ sandboxLevel: level })
    localStorage.setItem(STORAGE_KEYS.SANDBOX_LEVEL, level)
    if (!window.nova?.isElectron) return
    void (async () => {
      let authoritative: SandboxLevel = level
      try {
        // 主进程才是档位归属：放宽方向会弹原生确认，用户取消时返回旧值。
        const res = await window.nova.setSandboxPermission(level)
        authoritative = res.permission
      } catch {
        // IPC 失败（主进程未就绪等）：不能停在乐观值上 —— 界面显示「完全访问」
        // 而后端按上报值免审批，就是一次静默的状态漂移。回读权威值兜底。
        try {
          authoritative = (await window.nova.getSandboxPermission()).permission
        } catch {
          authoritative = level === 'full' ? 'standard' : level
        }
      }
      set({ sandboxLevel: authoritative })
      localStorage.setItem(STORAGE_KEYS.SANDBOX_LEVEL, authoritative)
    })()
  },

  adoptSandboxLevel: (level) => {
    // 只改内存 + localStorage，不调 IPC：主进程是档位权威，推回去可能
    // 再弹一次原生确认框（full 档位正是这么设计的）。
    set({ sandboxLevel: level })
    localStorage.setItem(STORAGE_KEYS.SANDBOX_LEVEL, level)
  },

  setTheme: (theme) => {
    localStorage.setItem(STORAGE_KEYS.THEME, theme)
    applyTheme(theme)
    // 主进程的 nativeTheme 与这里的 .dark 类是两套系统：标题栏叠层、系统滚动条、
    // 右键菜单的亮暗由主进程决定，不回报就会出现「深色界面 + 浅色标题栏」。
    window.nova?.setNativeTheme?.(theme)
    set({ theme })
  },

  toggleSidebar: () => {
    const next = !get().sidebarCollapsed
    localStorage.setItem(STORAGE_KEYS.SIDEBAR_COLLAPSED, next ? '1' : '0')
    set({ sidebarCollapsed: next })
  },

  // 程序化设定折叠态：只改内存态，不落 localStorage（理由见接口注释）。
  setSidebarCollapsed: (collapsed) => {
    set({ sidebarCollapsed: collapsed })
  },

  // 搜索改为居中弹窗（见 TaskSearchModal）：不再需要展开侧栏，也不再写折叠偏好。
  openSearch: () => set({ searchOpen: true }),

  closeSearch: () => set({ searchOpen: false }),

  openSettings: (section) => set({ settingsOpen: true, settingsSection: section ?? null }),

  closeSettings: () => set({ settingsOpen: false, settingsSection: null }),

  openMarket: () => set({ marketOpen: true }),

  closeMarket: () => set({ marketOpen: false }),

  getClientTools: (): ToolDefinition[] => {
    // 项目记忆工具随「项目记忆」开关走。关掉时连 schema 都不下发——
    // 注入侧（后端 projectMemory）同样受这个开关控制，两边必须一致，
    // 否则模型会调用一个"写了但下次读不出来"的工具。
    //
    // 提问（ask_user）与计划（update_plan）恒定下发，不设开关：它们没有系统副作用，
    // 且关掉就等于让模型在缺信息时瞎猜——用户真正想要的是「别乱来」而不是「别问我」。
    const { local } = readMemoryPrefs()
    const base = local
      ? CLIENT_TOOLS
      : CLIENT_TOOLS.filter(
          (t) => !(MEMORY_CLIENT_TOOL_NAMES as readonly string[]).includes(t.function.name)
        )
    return [...base, ...getMcpToolDefs()] as ToolDefinition[]
  }
}))
