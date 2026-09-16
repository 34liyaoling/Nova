import { useEffect, useState } from 'react'
import { AuthGate } from '@/components/auth/AuthGate'
import { Sidebar, TopBar } from '@/components/layout'
import { ChatView } from '@/components/chat/ChatView'
import { PreviewPane } from '@/components/preview'
import { SettingsPanel } from '@/components/settings/SettingsPanel'
import { ToastContainer } from '@/components/ui'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'

function MainApp(): JSX.Element {
  const [showSettings, setShowSettings] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(true)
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
  useEffect(() => {
    const projectPath = useWorkspaceStore.getState().projectPath
    const sandboxLevel = useWorkspaceStore.getState().sandboxLevel
    if (window.nova?.isElectron) {
      if (projectPath) {
        setProjectPath(projectPath, { syncToMain: true })
      }
      setSandboxLevel(sandboxLevel)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      {/* Top Bar */}
      <TopBar onOpenSettings={() => setShowSettings(true)} />

      {/* Main Content Area */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar */}
        <Sidebar onOpenSettings={() => setShowSettings(true)} />

        {/* Chat View */}
        <main className="flex flex-1 flex-col overflow-hidden">
          <ChatView />
        </main>

        {/* Right preview / artifact pane */}
        <PreviewPane
          open={previewOpen}
          onToggle={() => setPreviewOpen((prev) => !prev)}
        />
      </div>

      {/* Settings Modal */}
      <SettingsPanel isOpen={showSettings} onClose={() => setShowSettings(false)} />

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
