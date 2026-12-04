import { allRuns } from '@/stores/runStore'
import { useEffect, useState } from 'react'
import { AuthGate } from '@/components/auth/AuthGate'
import { Sidebar, TopBar, TaskSearchModal, PreviewResizer } from '@/components/layout'
import { ChatView } from '@/components/chat/ChatView'
import { PluginMarketPage } from '@/components/market/PluginMarketPage'
import { LoginPage } from '@/components/auth/LoginPage'
import { PreviewPane } from '@/components/preview'
import { Modal, ToastContainer } from '@/components/ui'
import { MandatoryUpdateOverlay } from '@/components/update/MandatoryUpdateOverlay'
import { useUpdateStore } from '@/stores/updateStore'
import { cn } from '@/utils/cn'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'
import { useSkillStore } from '@/stores/skillStore'
import { useAgentStore } from '@/stores/agentStore'
import { useChatStore } from '@/stores/chatStore'
import { usePreviewStore } from '@/stores/previewStore'
import { loadMcpTools, getMcpToolDefs } from '@/services/mcp'
import { getAgentPolicy } from '@/services/policy'
import { primeRuntimeEnv } from '@/services/runtimeEnv'
import { registerRuntimeProgressToasts } from '@/services/runtimeProgress'

function MainApp(): JSX.Element {
  const loadSystems = useWorkspaceStore((s) => s.loadSystems)
  const loadModels = useWorkspaceStore((s) => s.loadModels)
  const resetWorkspace = useWorkspaceStore((s) => s.reset)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  // 只取两个动作，不用 `useConversationStore()` 整店订阅：后者会让整个应用在会话
  // store 的任何一次变更（loading 标志、用量、文件变更…）上重渲染，而这些动作本身
  // 的引用是稳定的，单独订就够了。
  const loadConversations = useConversationStore((s) => s.loadConversations)
  const resetConversations = useConversationStore((s) => s.reset)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const userId = useAuthStore((s) => s.user?.userId)
  const projectPath = useWorkspaceStore((s) => s.projectPath)
  // 市场专家总开关（服务端下发）：默认关闭，关闭时不扫描、不上送专家定义。
  const marketAgentEnabled = useAgentStore((s) => s.enabled)
  // 插件市场占据主画布：打开时右栏（步骤检视器）与拖拽条一并让位，保持整页观感。
  const marketOpen = useWorkspaceStore((s) => s.marketOpen)
  // 右栏展开（铺满会话主区域）：纯 CSS 布局切换 —— 直接把聊天画布 display:none，
  // 右栏靠 flex-1 吃掉剩余宽度；不测量、不重排 diff。
  const previewExpanded = usePreviewStore((s) => s.previewExpanded)
  const previewOpen = usePreviewStore((s) => s.previewOpen)
  const paneExpanded = previewExpanded && !marketOpen

  // 未登录：不请求后端（避免必然的 401 噪音与错误态），并清掉上一个账号留下的
  // 会话/模型数据 —— 现在未登录也停在主界面，不清空就会把它们暴露在界面上。
  // 启动即预取本机环境事实块：主进程是纯 fs 探测（5–15ms），提前做掉，
  // 首条消息就不用现探。失败/超时静默，只是本次不带环境块。
  useEffect(() => {
    primeRuntimeEnv()
    // 自动补装运行时时的进度提示（不询问用户，只告知进度）。
    registerRuntimeProgressToasts()
  }, [])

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
    void useSkillStore.getState().scan(projectPath || null, userId ?? null)
  }, [isAuthenticated, projectPath, userId])

  // 市场专家开关：登录后先读服务端策略；读取失败按关闭处理（fail-closed）。
  useEffect(() => {
    if (!isAuthenticated) {
      useAgentStore.getState().setEnabled(false)
      return
    }
    let alive = true
    void getAgentPolicy()
      .then((p) => {
        if (alive) useAgentStore.getState().setEnabled(p.marketAgentEnabled === true)
      })
      .catch((e) => {
        if (!alive) return
        console.warn('[market-agent] 策略读取失败，按关闭处理:', e)
        useAgentStore.getState().setEnabled(false)
      })
    return () => {
      alive = false
    }
  }, [isAuthenticated, userId])

  // 市场专家扫描：仅在开关打开时执行。定义在用户本地（user × device 隔离），
  // 服务端读不到这些文件，聊天时由 chatStore 随请求上送。
  useEffect(() => {
    if (!isAuthenticated) {
      useAgentStore.getState().reset()
      return
    }
    if (!marketAgentEnabled) return
    void useAgentStore.getState().scan(userId ?? null)
  }, [isAuthenticated, userId, marketAgentEnabled])

  // MCP 租户切换：登录 / 换号 / 登出都必须重挂 server。
  // 不做这件事的话，上一个账号的 server（含其 env 凭据）会继续跑，
  // 新账号看到的却是旧账号的配置——跨账号泄漏就是从这里开始的。
  useEffect(() => {
    if (!isAuthenticated || !userId) {
      void window.nova?.mcp?.reloadAccount?.({ userId: null, deviceId: null })
      return
    }
    void window.nova?.plugins
      ?.getDeviceId()
      .then((deviceId) => window.nova?.mcp?.reloadAccount?.({ userId, deviceId }))
      .catch((e) => console.warn('[mcp] 租户切换失败：', e))
  }, [isAuthenticated, userId])

  // MCP 工具发现：主进程异步拉起本地 server（如 windows-mcp），可能晚于本效应就绪，
  // 首次为空时按间隔重试几次；server 始终起不来则工具集退回「内置 + 前端固定工具」。
  // 有限重试兜不住「首次启动装依赖超过重试窗口」的情况（会整会话都拿不到 mcp__*），
  // 因此先订阅主进程的就绪广播：server 全部拉起后主动刷新一次缓存。
  useEffect(() => {
    let cancelled = false
    // 重试定时器要能被卸载清掉：否则组件卸载后它仍会醒来跑一轮（虽然 cancelled
    // 会让它不写状态，但白跑一次 IPC 与工具发现，且在测试里会拖住进程退出）。
    let retryTimer: number | undefined
    const offReady = window.nova?.mcp?.onReady?.(() => {
      if (!cancelled) void loadMcpTools()
    })
    const attempt = async (retries: number): Promise<void> => {
      await loadMcpTools()
      if (!cancelled && retries > 0 && getMcpToolDefs().length === 0) {
        retryTimer = window.setTimeout(() => void attempt(retries - 1), 5000)
      }
    }
    void attempt(3)
    return () => {
      cancelled = true
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
      offReady?.()
    }
  }, [])

  // Re-sync persisted sandbox state to the main process on startup, so the
  // path-scope checks use the last chosen project root before any user action.
  // 主题同理：main.tsx 已在首帧前把 .dark 类贴好，但主进程还不知道 —— 不回报
  // 一次的话标题栏叠层会停在 nativeTheme 的默认值（system）上。
  useEffect(() => {
    const projectPath = useWorkspaceStore.getState().projectPath
    const theme = useWorkspaceStore.getState().theme
    if (window.nova?.isElectron) {
      if (projectPath) {
        void setProjectPath(projectPath, { syncToMain: true })
      }
      // 沙箱档位以主进程为权威：它持久化了用户的授权决策（full 档位含一次
      // 原生弹窗确认），启动时查询对齐即可。不要无条件推入 —— 那会让主进程
      // 每次启动都把「升级到 full」重新确认一遍。
      void window.nova.getSandboxPermission().then((res) => {
        useWorkspaceStore.getState().adoptSandboxLevel(res.permission)
      })
      window.nova.setNativeTheme(theme)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 自动更新：挂载即对齐主进程状态快照并订阅事件流（init 幂等，store 内防重订阅）。
  // 强制更新遮罩在最外层渲染，盖过登录页在内的全部界面（不更新不可用）。
  useEffect(() => {
    useUpdateStore.getState().init()
  }, [])

  // ── 关窗确认（取消链路的一环） ──────────────────────────────────────────
  // 主进程 intercept close 后询问这里：有活跃任务 → 弹确认框，用户确认后
  // 逐会话 cancelStream（杀本地工具 + 后端落库 interrupted）再放行退出；
  // 零任务 → 直接放行。
  //
  // 弹框前先回报 app:quit-ack：主进程那个 5s 兜底只用于「渲染层没接住询问」
  // （崩溃/卡死到连这条消息都没收到），一旦接住就该归用户慢慢决定 —— 不 ACK
  // 的话，用户看确认框超过 5s 会被超时直接关窗。ACK 之后主进程改由存活信号
  // （render-process-gone / unresponsive）兜「用户决策前渲染层挂掉」。
  const [quitConfirmOpen, setQuitConfirmOpen] = useState(false)
  useEffect(() => {
    if (!window.nova?.isElectron) return
    return window.nova.onConfirmQuit(() => {
      const activeCount = Object.values(allRuns()).filter(
        (r) => r.isStreaming
      ).length
      if (activeCount > 0) {
        setQuitConfirmOpen(true)
        void window.nova.app.quitAck()
      } else void window.nova.app.quit()
    })
  }, [])

  const handleQuitConfirm = async (): Promise<void> => {
    setQuitConfirmOpen(false)
    const activeIds = Object.entries(allRuns())
      .filter(([, r]) => r.isStreaming)
      .map(([id]) => Number(id))
    // 逐会话走完整取消链路（与点「停止」同一实现）：本地工具先杀，
    // 后端 /cancel 落库 interrupted，然后才允许进程退出。
    await Promise.allSettled(
      activeIds.map((id) => useChatStore.getState().cancelStream(id))
    )
    await window.nova.app.quit()
  }

  // 用户放弃退出：关掉确认框，并回报主进程撤掉这次的关闭与兜底定时器。
  // 不回报的话，主进程那个 5s 超时仍会到点关窗 —— 「取消」等于没生效。
  const handleQuitCancel = (): void => {
    setQuitConfirmOpen(false)
    void window.nova.app.cancelQuit()
  }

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
      const preview = usePreviewStore.getState()

      if (width < SIDEBAR_MIN && !workspace.sidebarCollapsed) {
        workspace.setSidebarCollapsed(true)
        auto.sidebar = true
      } else if (width >= SIDEBAR_MIN && auto.sidebar) {
        workspace.setSidebarCollapsed(false)
        auto.sidebar = false
      }

      if (width < PREVIEW_MIN && preview.previewOpen && preview.previewView !== 'diff') {
        preview.setPreviewOpen(false)
        auto.preview = true
      } else if (width >= PREVIEW_MIN && auto.preview) {
        preview.setPreviewOpen(true)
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
        <main
          style={paneExpanded ? { display: 'none' } : undefined}
          className="m-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-elevation-1 transition-colors duration-slow ease-standard"
        >
          {isAuthenticated ? (
            marketOpen ? (
              <PluginMarketPage />
            ) : (
              <ChatView />
            )
          ) : (
            <LoginPage />
          )}
        </main>

        {/* 聊天画布 / 右栏之间的零宽拖拽分隔条（右栏保持无容器观感，见组件注释）。
            展开态没有可拖动的对象，整条隐藏。 */}
        {previewOpen && !marketOpen && !previewExpanded && <PreviewResizer />}

        {/* Right pane — 步骤检视器：跟随主叙事区里被点中的那一步。
            常驻挂载：关闭态折成 40px 轨道，展开入口就在轨道内（原位置）。 */}
        {!marketOpen && <PreviewPane />}
      </div>

      {/* Toast Notifications */}
      <ToastContainer />

      {/* 越界 / 不可校验操作的确认框（替代主进程原生 MessageBox）：
          挂在这里而不是某个页面内，因为它可能在任意页面（含登录页）被触发，
          且必须是全局唯一实例 —— 主进程侧也是串行发请求的。 */}

      {/* 关窗确认：有任务在跑时拦截退出（见 onConfirmQuit 订阅） */}
      <Modal
        isOpen={quitConfirmOpen}
        onClose={handleQuitCancel}
        title="退出确认"
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-foreground">
            有任务正在执行，退出将中断这些任务。已生成的内容会保留，未执行完的操作会被终止。
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={handleQuitCancel}
              className="rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground shadow-elevation-1 transition-colors hover:border-primary/40 hover:bg-accent/50"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleQuitConfirm()}
              className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground shadow-elevation-1 transition-colors hover:bg-primary/90"
            >
              退出并中断
            </button>
          </div>
        </div>
      </Modal>

      {/* 任务搜索弹窗：顶栏搜索按钮 / Ctrl+G 打开（取代侧栏常驻搜索框） */}
      <TaskSearchModal />
    </div>
  )
}

export default function App(): JSX.Element {
  return (
    <>
      <AuthGate>
        <MainApp />
      </AuthGate>
      {/* dev 标识：dev 版与安装版可同时运行（dev 用独立 userData，见主进程注释），
          界面长得一样，靠这枚角标区分。pointer-events-none 保证不挡任何点击，
          select-none 避免拖选时被选中；只在 dev 构建里出现，打包产物不含此行。
          放顶部居中：底部左侧是侧栏用户菜单、右下角是内容区，都不适合常驻。 */}
      {import.meta.env.DEV && (
        <div className="pointer-events-none fixed left-1/2 top-1 z-[300] -translate-x-1/2 select-none rounded-md bg-amber-500 px-2 py-0.5 text-[11px] font-bold tracking-wider text-white shadow-lg">
          DEV
        </div>
      )}
    </>
  )
}
