import {
  type FC,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import {
  ArrowUp,
  Square,
  FolderOpen,
  Plus,
  ShieldCheck,
  Mic,
  ChevronDown,
  X,
} from 'lucide-react'
import { cn } from '@/utils/cn'
import { useChatStore } from '@/stores/chatStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'
import { Dropdown, showToast } from '@/components/ui'

export interface ChatInputProps {
  conversationId: number
  /**
   * docked（默认）：常驻在正文画布底部的输入条。
   * centered：新建任务空态下由 EmptyState 摆到页面中部的输入框 —— 去掉底部条的
   * 内边距与底色，宽度交给外层约束，其余（圆角描边、工具条、选项行）完全一致，
   * 保证「同一个输入框」在两处只是摆放不同。
   */
  variant?: 'docked' | 'centered'
}

const MIN_HEIGHT = 44
const MAX_HEIGHT = 160

/** Options for the "完全访问" permission dropdown. */
const ACCESS_OPTIONS = [
  { key: 'readonly', label: '只读' },
  { key: 'standard', label: '标准' },
  { key: 'full', label: '完全访问' },
]

/** Default input placeholder, mirroring the Trae-style product copy. */
const PLACEHOLDER =
  '帮你编写代码、调试 Bug、优化性能等开发工作，交付生产级代码产物。'

export const ChatInput: FC<ChatInputProps> = ({ conversationId, variant = 'docked' }) => {
  const isStreaming = useChatStore((s) => s.isStreaming)
  const streamingStatus = useChatStore((s) => s.streamingStatus)
  const sendMessage = useChatStore((s) => s.sendMessage)
  const cancelStream = useChatStore((s) => s.cancelStream)

  const currentSystemCode = useWorkspaceStore((s) => s.currentSystemCode)
  const selectedModel = useWorkspaceStore((s) => s.selectedModel)
  const models = useWorkspaceStore((s) => s.models)
  const setModel = useWorkspaceStore((s) => s.setModel)
  const projectPath = useWorkspaceStore((s) => s.projectPath)
  const sandboxLevel = useWorkspaceStore((s) => s.sandboxLevel)
  const setSandboxLevel = useWorkspaceStore((s) => s.setSandboxLevel)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  const ensureSessionWorkspace = useWorkspaceStore((s) => s.ensureSessionWorkspace)
  const getToolsForCurrentSystem = useWorkspaceStore(
    (s) => s.getToolsForCurrentSystem
  )

  const createConversation = useConversationStore((s) => s.createConversation)
  const selectConversation = useConversationStore((s) => s.selectConversation)
  const startNewConversation = useConversationStore(
    (s) => s.startNewConversation
  )
  const loadConversations = useConversationStore((s) => s.loadConversations)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)

  const [value, setValue] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  // 输入框被占用的原因分两类，提示语必须对应不同：
  //  - 未登录：根本没有会话可发（后端一律 401），提示去左下角登录；
  //  - 流式进行中 / 等授权 / 等工具结果：系统在忙或等你操作。
  const isBusy =
    isStreaming ||
    streamingStatus === 'awaiting_approval' ||
    streamingStatus === 'awaiting_tool'
  const isInputDisabled = isBusy || !isAuthenticated
  const showStop = isStreaming
  const canSend = value.trim().length > 0 && !isInputDisabled

  // 占用输入框的原因不同，提示必须不同：把「等你授权」写成「正在生成」会让用户
  // 以为系统在忙、从而干等一个其实在等他自己的状态。
  const busyPlaceholder =
    streamingStatus === 'awaiting_approval'
      ? '等待你的授权…'
      : streamingStatus === 'awaiting_tool'
        ? '正在执行工具…'
        : '正在生成回复…'
  const inputPlaceholder = !isAuthenticated
    ? '请先登录（左下角用户菜单 → 登录 / 注册）'
    : isBusy
      ? busyPlaceholder
      : PLACEHOLDER

  const currentModel = models.find((m) => m.id === selectedModel)

  // ── Listen for quick-start prompts from the empty state ───────────────
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ value?: string }>).detail
      if (!detail?.value) return
      setValue(detail.value)
      requestAnimationFrame(() => {
        textareaRef.current?.focus()
      })
    }
    window.addEventListener('nova:set-input', handler)
    return () => window.removeEventListener('nova:set-input', handler)
  }, [])

  // ── Auto-resize the textarea ──────────────────────────────────────────
  const resize = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const next = Math.min(Math.max(el.scrollHeight, MIN_HEIGHT), MAX_HEIGHT)
    el.style.height = `${next}px`
  }, [])

  useEffect(() => {
    resize()
  }, [value, resize])

  // ── Send handler ────────────────────────────────────────────────────────
  const handleSend = useCallback(async () => {
    const content = value.trim()
    if (!content || isInputDisabled) return

    setValue('')
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) el.style.height = `${MIN_HEIGHT}px`
    })

    const options = {
      mode: currentSystemCode,
      model: selectedModel,
      tools: getToolsForCurrentSystem(),
      projectPath: projectPath || undefined,
    }

    // No conversation yet (e.g. the empty state input): create one first.
    if (conversationId <= 0) {
      try {
        const conversation = await createConversation({
          title: '新对话',
          model: selectedModel,
          projectPath: projectPath || undefined,
        })
        await selectConversation(conversation.id)
        const effectiveProjectPath = await ensureSessionWorkspace(conversation.id)
        await sendMessage(conversation.id, content, { ...options, projectPath: effectiveProjectPath })
      } catch (err) {
        const message =
          err instanceof Error ? err.message : '创建对话失败，请重试'
        showToast('error', message)
        console.error('[ChatInput] createConversation failed:', err)
      }
      return
    }

    // 已存在会话：按会话 id 申请/复用工作目录（幂等），作为本轮的 projectPath 下发。
    const effectiveProjectPath = await ensureSessionWorkspace(conversationId)
    void sendMessage(conversationId, content, { ...options, projectPath: effectiveProjectPath })
  }, [
    value,
    isInputDisabled,
    sendMessage,
    conversationId,
    currentSystemCode,
    selectedModel,
    getToolsForCurrentSystem,
    projectPath,
    createConversation,
    selectConversation,
    ensureSessionWorkspace,
  ])

  // ── Stop handler ───────────────────────────────────────────────────────
  const handleStop = useCallback(() => {
    void cancelStream(conversationId)
  }, [cancelStream, conversationId])

  // ── Select project folder via native system dialog ────────────────────
  const handleSelectFolder = useCallback(async () => {
    if (!window.nova?.isElectron) {
      showToast('info', '仅桌面端支持选择文件夹')
      return
    }
    try {
      const result = await window.nova.selectFolder()
      if (!result.canceled && result.path) {
        // setProjectPath 会同步到主进程沙箱并做校验：过宽/非法目录会被拒绝，
        // 此时不能提示成功，要把错误回显出来。
        // 切换文件夹后：清空当前会话回到空态，并重载新文件夹下的会话列表
        const applied = await setProjectPath(result.path)
        if (!applied.ok) {
          showToast('error', applied.error ?? '切换项目文件夹失败')
          return
        }
        startNewConversation()
        void loadConversations()
        showToast('success', '已切换项目文件夹')
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      showToast('error', `选择文件夹失败：${detail}`)
      console.error('[ChatInput] selectFolder error:', err)
    }
  }, [setProjectPath, startNewConversation, loadConversations])

  // 清除已选项目文件夹（仅新建任务/空态显示）。清空后主进程沙箱根同步清空。
  const handleClearFolder = useCallback(() => {
    void setProjectPath('', { syncToMain: true })
  }, [setProjectPath])

  // ── Keyboard handler: Enter to send, Shift+Enter for newline ──────────
  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault()
        void handleSend()
      }
    },
    [handleSend]
  )

  const modelItems = models.map((m) => ({
    label: m.name,
    onClick: () => setModel(m.id),
  }))

  const accessItems = ACCESS_OPTIONS.map((opt) => ({
    label: opt.label,
    onClick: () => setSandboxLevel(opt.key as typeof sandboxLevel),
    icon:
      sandboxLevel === opt.key ? (
        <ShieldCheck className="h-4 w-4 text-primary" />
      ) : undefined,
  }))

  const centered = variant === 'centered'

  return (
    // 底色跟随正文画布（bg-card）：此前铺的是 bg-background，比画布沉一档，在画布
    // 底部压出一条灰带。这里也不画上边界横线 —— 输入框本体的圆角描边 + 投影已足以
    // 把自己从画布里抬起来，再加一条横线只是凭空多一道分割。
    //
    // centered 变体下这一层只剩宽度约束：位置由 EmptyState 决定，底部条的内边距与
    // 底色都不需要。
    <div className={centered ? 'w-full' : 'shrink-0 bg-card px-4 pb-3 pt-2.5'}>
      <div className="mx-auto w-full max-w-3xl">
        {/* ── Composer container ─────────────────────────────────────────
            输入框是正文画布上唯一「抬起来」的容器：画布是白的，它也白，所以靠
            加重的描边 + 投影与画布分开；聚焦时投影再加一档，让当前焦点所在有物理感。 */}
        <div
          className={cn(
            'rounded-2xl border border-border-strong bg-card p-2 shadow-elevation-2 transition-all',
            'focus-within:border-primary/60 focus-within:shadow-elevation-3'
          )}
        >
          <textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isInputDisabled}
            placeholder={inputPlaceholder}
            rows={1}
            className={cn(
              'w-full resize-none bg-transparent px-1.5 py-2 text-sm leading-relaxed text-foreground',
              'placeholder:text-muted-foreground/70',
              'focus-visible:outline-none',
              'disabled:cursor-not-allowed disabled:opacity-60'
            )}
            style={{ minHeight: MIN_HEIGHT, maxHeight: MAX_HEIGHT }}
          />

          {/* ── Toolbar ──────────────────────────────────────────────── */}
          <div className="mt-0.5 flex items-center justify-between gap-2 px-1">
            {/* Left group */}
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-label="添加附件"
                onClick={() => showToast('info', '附件功能开发中')}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Plus className="h-4 w-4" />
              </button>

              {/* 完全访问 dropdown */}
              <Dropdown
                trigger={
                  <span className="flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted">
                    <span className="relative flex items-center">
                      <ShieldCheck className="h-3.5 w-3.5" />
                      <span
                        className={cn(
                          'absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full',
                          sandboxLevel === 'full' ? 'bg-orange-400' : 'bg-muted-foreground/50'
                        )}
                      />
                    </span>
                    {ACCESS_OPTIONS.find((o) => o.key === sandboxLevel)?.label ??
                      '标准'}
                    <ChevronDown className="h-3 w-3 text-muted-foreground" />
                  </span>
                }
                items={accessItems}
                side="top"
              />
            </div>

            {/* Right group */}
            <div className="flex items-center gap-0.5">
              <Dropdown
                trigger={
                  <span className="flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted">
                    <span className="max-w-[110px] truncate">
                      {currentModel?.name ?? selectedModel ?? '选择模型'}
                    </span>
                    <ChevronDown className="h-3 w-3 text-muted-foreground" />
                  </span>
                }
                items={modelItems}
                align="right"
                side="top"
              />
              <button
                type="button"
                aria-label="语音输入"
                onClick={() => showToast('info', '语音输入开发中')}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Mic className="h-4 w-4" />
              </button>

              {showStop ? (
                <button
                  type="button"
                  onClick={handleStop}
                  aria-label="停止生成"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-destructive/40 text-destructive transition-colors hover:bg-destructive/10"
                >
                  <Square className="h-3.5 w-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={!canSend}
                  aria-label="发送消息"
                  className={cn(
                    'flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all',
                    canSend
                      ? 'bg-primary text-primary-foreground shadow-elevation-1 hover:opacity-90'
                      : 'bg-muted text-muted-foreground/50'
                  )}
                >
                  <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* ── Options row: workspace + project folder ─────────────────── */}
        <div className="mt-2 flex flex-wrap items-center gap-2 px-1">
          <button
            type="button"
            onClick={handleSelectFolder}
            className="flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            title={`当前项目文件夹：${projectPath || '未选择'}`}
          >
            <FolderOpen className="h-3 w-3 shrink-0" />
            <span className="truncate">
              {projectPath
                ? projectPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
                : '选择文件夹（可选）'}
            </span>
          </button>
          {conversationId <= 0 && projectPath && (
            <button
              type="button"
              onClick={handleClearFolder}
              className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-card text-muted-foreground transition-colors hover:border-red-400/50 hover:text-red-500"
              title="清除选择的文件夹"
              aria-label="清除选择的文件夹"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export default ChatInput
