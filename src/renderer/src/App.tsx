import { useEffect } from 'react'
import { AuthGate } from '@/components/auth/AuthGate'
import { Sidebar, TopBar, TaskSearchModal } from '@/components/layout'
import { ChatView } from '@/components/chat/ChatView'
import { LoginPage } from '@/components/auth/LoginPage'
import { PreviewPane } from '@/components/preview'
import { ToastContainer } from '@/components/ui'
import { MandatoryUpdateOverlay } from '@/components/update/MandatoryUpdateOverlay'
import { useUpdateStore } from '@/stores/updateStore'
import { cn } from '@/utils/cn'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'
import { useSkillStore } from '@/stores/skillStore'
import { useChatStore } from '@/stores/chatStore'
import { loadMcpTools, getMcpToolDefs } from '@/services/mcp'

function MainApp(): JSX.Element {
  const loadSystems = useWorkspaceStore((s) => s.loadSystems)
  const loadModels = useWorkspaceStore((s) => s.loadModels)
  const resetWorkspace = useWorkspaceStore((s) => s.reset)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  const setSandboxLevel = useWorkspaceStore((s) => s.setSandboxLevel)
  const { loadConversations, reset: resetConversations } = useConversationStore()
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const projectPath = useWorkspaceStore((s) => s.projectPath)

  // 未登录：不请求后端（避免必然的 401 噪音与错误态），并清掉上一个账号留下的
  // 会话/模型数据 —— 现在未登录也停在主界面，不清空就会把它们暴露在界面上。
  // 已登录：拉取工作区系统、模型与会话列表。
  // checkSession 是异步的：首帧尚未登录，拿到用户后本效应会因 isAuthenticated
  // 变化再跑一次，那时才真正发请求。
  useEffect(() => {
    if (!isAuthenticated) {
      resetConversations()
      resetWorkspace()
      // 每个会话的运行态同样属于上一个账号，一并清空，避免登出后侧栏仍显示
      // 上一个账号残留的「运行中」标记。
      useChatStore.getState().resetAllRuns()
      return
    }
    loadSystems()
    loadModels()
    loadConversations()
  }, [
    isAuthenticated,
    loadSystems,
    loadModels,
    loadConversations,
    resetConversations,
    resetWorkspace,
  ])

  // 技能扫描：登录后扫一次本地技能目录（服务端不存储技能，纯本地发现）。
  // 项目根变化时重扫，以把该项目下的局部技能纳入（局部覆盖同名全局）。
  useEffect(() => {
    if (!isAuthenticated) return
    void useSkillStore.getState().scan(projectPath || null)
  }, [isAuthenticated, projectPath])

  // MCP 工具发现：主进程异步拉起本地 server（如 windows-mcp），可能晚于本效应就绪，
  // 首次为空时按间隔重试几次；server 始终起不来则工具集退回「内置 + 前端固定工具」。
  // 有限重试兜不住「首次启动装依赖超过重试窗口」的情况（会整会话都拿不到 mcp__*），
  // 因此先订阅主进程的就绪广播：server 全部拉起后主动刷新一次缓存。
  useEffect(() => {
    let cancelled = false
    const offReady = window.nova?.mcp?.onReady?.(() => {
      if (!cancelled) void loadMcpTools()
    })
    const attempt = async (retries: number): Promise<void> => {
      await loadMcpTools()
      if (!cancelled && retries > 0 && getMcpToolDefs().length === 0) {
        window.setTimeout(() => void attempt(retries - 1), 5000)
      }
    }
    void attempt(3)
    return () => {
      cancelled = true
      offReady?.()
    }
  }, [])

  // Re-sync persisted sandbox state to the main process on startup, so the
  // path-scope checks use the last chosen project root before any user action.
  // 主题同理：main.tsx 已在首帧前把 .dark 类贴好，但主进程还不知道 —— 不回报
  // 一次的话标题栏叠层会停在 nativeTheme 的默认值（system）上。
  useEffect(() => {
    const projectPath = useWorkspaceStore.getState().projectPath
    const sandboxLevel = useWorkspaceStore.getState().sandboxLevel
    const theme = useWorkspaceStore.getState().theme
    if (window.nova?.isElectron) {
      if (projectPath) {
        void setProjectPath(projectPath, { syncToMain: true })
      }
      setSandboxLevel(sandboxLevel)
      window.nova.setNativeTheme(theme)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 自动更新：挂载即对齐主进程状态快照并订阅事件流（init 幂等，store 内防重订阅）。
  // 强制更新遮罩在最外层渲染，盖过登录页在内的全部界面（不更新不可用）。
  useEffect(() => {
    useUpdateStore.getState().init()
  }, [])

  // ── 窄窗口下自动收拢两侧栏 ──────────────────────────────────────────────
  // 轨道是「250px + 自适应 + 340px」的三栏，且两侧栏都是 shrink-0：视口窄到 600px
  // 附近时，中间画布的弹性宽度会被挤成 0（画布整个消失）、右栏还会被 overflow-hidden
  // 静默切掉一截 —— 界面看上去就是坏的。这里按视口宽度自动收拢两侧栏。
  //
  // 三条约定：
  //   · 只收拢、不擅自展开用户手动折叠的面板；还原时也只还原「当初由本效应收的」；
  //   · 正在看文件变更 diff 时不收右栏 —— 那是用户主动打开的，且面板本身要够宽才读得了；
  //   · 不写 localStorage（见 setSidebarCollapsed）：窗口尺寸是临时状态。
  useEffect(() => {
    // 阈值取两侧栏各自宽度之上再留出正文该有的余量：右栏 340px、左栏 250px。
    // 1080 是「双栏全开时画布仍有 ~474px」的下限；早先取 900 会让 900–1000 这段
    // 窗口的画布只剩 300px 出头，比收起右栏更难看。
    const PREVIEW_MIN = 1080
    const SIDEBAR_MIN = 740
    // 记录「由本效应收了」的那几栏，避免把用户自己的折叠/展开选择一起翻回来。
    const auto = { sidebar: false, preview: false }

    const sync = (): void => {
      const width = window.innerWidth
      const workspace = useWorkspaceStore.getState()
      const chat = useChatStore.getState()

      if (width < SIDEBAR_MIN && !workspace.sidebarCollapsed) {
        workspace.setSidebarCollapsed(true)
        auto.sidebar = true
      } else if (width >= SIDEBAR_MIN && auto.sidebar) {
        workspace.setSidebarCollapsed(false)
        auto.sidebar = false
      }

      if (width < PREVIEW_MIN && chat.previewOpen && chat.previewView !== 'diff') {
        chat.setPreviewOpen(false)
        auto.preview = true
      } else if (width >= PREVIEW_MIN && auto.preview) {
        chat.setPreviewOpen(true)
        auto.preview = false
      }
    }

    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [])

  return (
    // 主题过渡只加在这四处表面（根容器 / 顶栏 / 侧栏 / 正文区），让明暗切换时底色
    // 一起淡变；不做全站通配过渡 —— 否则按钮悬停反馈也会被拖到 260ms，手感变钝。
    //
    // 根容器不再画四边描边：窗口四角是系统裁的圆角，而这圈直角线沿方形 DOM 边画到
    // 角上会被斜切，留下「断线 + 硬角」——去掉后系统圆角才能干净显现。窗口自身的
    // 边界交给系统，界面内部不再用最外层框线去「闭合」。
    <div className="mica-surface flex h-screen flex-col overflow-hidden bg-background text-foreground transition-colors duration-slow ease-standard">
      {/* 强制更新遮罩：mandatory 时接管全部界面（含登录页），必须最先渲染 */}
      <MandatoryUpdateOverlay />

      {/* Top Bar */}
      <TopBar />

      {/* Main Content Area —— 未登录时整块内容区设为不可点击（pointer-events-none），
          只有画布里的登录页自己开了 pointer-events-auto：侧栏、右栏、任务列表在
          登录前都点不动。顶栏不在这一层，窗口控制按钮不受影响。 */}
      <div
        className={cn(
          'flex flex-1 overflow-hidden',
          !isAuthenticated && 'pointer-events-none'
        )}
      >
        {/* Sidebar */}
        <Sidebar />

        {/* Chat View。布局从「九宫格」改成「轨道 + 圆角画布」：两侧栏与顶栏同底色、
            不画分界线，连成一整块轨道（Mica 可用时即材质）；正文是浮在轨道上的一张
            圆角卡片 —— 靠卡片自身的描边与投影与轨道分开，而不是靠网格线。

            未登录时这张画布不再放行对话：整块让给 <LoginPage />，登录成功后
            isAuthenticated 变化，自动切回 <ChatView />。 */}
        <main className="m-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-elevation-1 transition-colors duration-slow ease-standard">
          {isAuthenticated ? <ChatView /> : <LoginPage />}
        </main>

        {/* Right pane — 步骤检视器：跟随主叙事区里被点中的那一步 */}
        <PreviewPane />
      </div>

      {/* Toast Notifications */}
      <ToastContainer />

      {/* 任务搜索弹窗：顶栏搜索按钮 / Ctrl+G 打开（取代侧栏常驻搜索框） */}
      <TaskSearchModal />
    </div>
  )
}

export default function App(): JSX.Element {
  return (
    <AuthGate>
      <MainApp />
    </AuthGate>
  )
}
