import { useEffect } from 'react'
import { AuthGate } from '@/components/auth/AuthGate'
import { Sidebar, TopBar } from '@/components/layout'
import { ChatView } from '@/components/chat/ChatView'
import { PreviewPane } from '@/components/preview'
import { ToastContainer } from '@/components/ui'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'

function MainApp(): JSX.Element {
  const loadSystems = useWorkspaceStore((s) => s.loadSystems)
  const loadModels = useWorkspaceStore((s) => s.loadModels)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  const setSandboxLevel = useWorkspaceStore((s) => s.setSandboxLevel)
  const { loadConversations } = useConversationStore()

  // Load workspace systems and models on app start
  useEffect(() => {
    loadSystems()
    loadModels()
    loadConversations()
  }, [loadSystems, loadModels, loadConversations])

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
    <div className="mica-surface flex h-screen flex-col overflow-hidden bg-background text-foreground transition-colors duration-slow ease-standard">
      {/* Top Bar */}
      <TopBar />

      {/* Main Content Area */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar */}
        <Sidebar />

        {/* Chat View。bg-background 是 Mica 分层的兜底：侧栏与顶栏让开材质后，
            正文区必须自己保证实底，否则壁纸会渗进正文，对比度失控。 */}
        <main className="flex flex-1 flex-col overflow-hidden bg-background transition-colors duration-slow ease-standard">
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
