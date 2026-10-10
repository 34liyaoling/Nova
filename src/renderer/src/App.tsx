import { useEffect } from 'react'
import { AuthGate } from '@/components/auth/AuthGate'
import { Sidebar, TopBar } from '@/components/layout'
import { ChatView } from '@/components/chat/ChatView'
import { LoginPage } from '@/components/auth/LoginPage'
import { PreviewPane } from '@/components/preview'
import { ToastContainer } from '@/components/ui'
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

  return (
    // 主题过渡只加在这四处表面（根容器 / 顶栏 / 侧栏 / 正文区），让明暗切换时底色
    // 一起淡变；不做全站通配过渡 —— 否则按钮悬停反馈也会被拖到 260ms，手感变钝。
    //
    // 根容器不再画四边描边：窗口四角是系统裁的圆角，而这圈直角线沿方形 DOM 边画到
    // 角上会被斜切，留下「断线 + 硬角」——去掉后系统圆角才能干净显现。窗口自身的
    // 边界交给系统，界面内部不再用最外层框线去「闭合」。
    <div className="mica-surface flex h-screen flex-col overflow-hidden bg-background text-foreground transition-colors duration-slow ease-standard">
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
        <main className="m-2 flex flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-elevation-1 transition-colors duration-slow ease-standard">
          {isAuthenticated ? <ChatView /> : <LoginPage />}
        </main>

        {/* Right pane — 步骤检视器：跟随主叙事区里被点中的那一步 */}
        <PreviewPane />
      </div>

      {/* Toast Notifications */}
      <ToastContainer />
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
