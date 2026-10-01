import { useEffect } from 'react'
import { AuthGate } from '@/components/auth/AuthGate'
import { Sidebar, TopBar } from '@/components/layout'
import { ChatView } from '@/components/chat/ChatView'
import { PreviewPane } from '@/components/preview'
import { ToastContainer } from '@/components/ui'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'

function MainApp(): JSX.Element {
  const loadSystems = useWorkspaceStore((s) => s.loadSystems)
  const loadModels = useWorkspaceStore((s) => s.loadModels)
  const resetWorkspace = useWorkspaceStore((s) => s.reset)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  const setSandboxLevel = useWorkspaceStore((s) => s.setSandboxLevel)
  const { loadConversations, reset: resetConversations } = useConversationStore()
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)

  // 未登录：不请求后端（避免必然的 401 噪音与错误态），并清掉上一个账号留下的
  // 会话/模型数据 —— 现在未登录也停在主界面，不清空就会把它们暴露在界面上。
  // 已登录：拉取工作区系统、模型与会话列表。
  // checkSession 是异步的：首帧尚未登录，拿到用户后本效应会因 isAuthenticated
  // 变化再跑一次，那时才真正发请求。
  useEffect(() => {
    if (!isAuthenticated) {
      resetConversations()
      resetWorkspace()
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
    // 根容器这圈 border 是「最外层容器」的边界：顶栏/侧栏/右栏各自只画朝内的那一
    // 条线，窗口自身的四条外边缘原本没有任何描边。它只用最轻的 border —— 这圈线
    // 的职责是「闭合」，不是「分割」，用 strong 会和面板分界线一起把窗口切成九宫格。
    // 注意必须用 border 而不是 ring-inset：inset 阴影画在元素自身背景层，会被
    // 顶栏/侧栏那层不透明底色直接盖住。
    <div className="mica-surface flex h-screen flex-col overflow-hidden border border-border bg-background text-foreground transition-colors duration-slow ease-standard">
      {/* Top Bar */}
      <TopBar />

      {/* Main Content Area */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar */}
        <Sidebar />

        {/* Chat View。bg-card 是 Mica 分层的兜底，也是表面梯级的一环：两侧轨道
            走 sidebar 色、正文画布走 card 色，三栏才不是同一张纸。 */}
        <main className="flex flex-1 flex-col overflow-hidden bg-card transition-colors duration-slow ease-standard">
          <ChatView />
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
