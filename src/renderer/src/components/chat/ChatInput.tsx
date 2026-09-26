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
  Paperclip,
  Image as ImageIcon,
  Mic,
  ChevronDown,
  X,
} from 'lucide-react'
import { cn } from '@/utils/cn'
import { useChatStore } from '@/stores/chatStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'
import { Dropdown, showToast } from '@/components/ui'

export interface ChatInputProps {
  conversationId: number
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

export const ChatInput: FC<ChatInputProps> = ({ conversationId }) => {
  const isStreaming = useChatStore((s) => s.isStreaming)
  const streamingStatus = useChatStore((s) => s.streamingStatus)
  const sendMessage = useChatStore((s) => s.sendMessage)
  const cancelStream = useChatStore((s) => s.cancelStream)

  const currentSystemCode = useWorkspaceStore((s) => s.currentSystemCode)
  const currentSystem = useWorkspaceStore((s) => s.currentSystem)
  const selectedModel = useWorkspaceStore((s) => s.selectedModel)
  const models = useWorkspaceStore((s) => s.models)
  const setModel = useWorkspaceStore((s) => s.setModel)
  const projectPath = useWorkspaceStore((s) => s.projectPath)
  const sandboxLevel = useWorkspaceStore((s) => s.sandboxLevel)
  const setSandboxLevel = useWorkspaceStore((s) => s.setSandboxLevel)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  const getToolsForCurrentSystem = useWorkspaceStore(
    (s) => s.getToolsForCurrentSystem
  )

  const createConversation = useConversationStore((s) => s.createConversation)
  const selectConversation = useConversationStore((s) => s.selectConversation)
  const startNewConversation = useConversationStore(
    (s) => s.startNewConversation
  )
  const loadConversations = useConversationStore((s) => s.loadConversations)

  const [value, setValue] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const isInputDisabled =
    isStreaming ||
    streamingStatus === 'awaiting_approval' ||
    streamingStatus === 'awaiting_tool'
  const showStop = isStreaming
  const canSend = value.trim().length > 0 && !isInputDisabled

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

    // 未选择项目文件夹时：为（新建或已存在的）会话分配隔离的默认工作目录，
    // 并把该目录作为本会话的 effective projectPath 下发（AI 产物与工具运行的落点）。
    // 覆盖 conversationId>0 但 DB 会话无 projectPath 的情况（否则工具会因"未选择文件夹"被拒）。
    const allocateWorkspace = async (cid: number) => {
      let effectiveProjectPath = projectPath || undefined
      if (!projectPath && window.nova?.isElectron) {
        try {
          const ws = await window.nova.setSessionWorkspace(cid)
          if (ws.ok && ws.path) {
            effectiveProjectPath = ws.path
            setProjectPath(ws.path, { syncToMain: true })
          }
        } catch {
          // 创建失败不阻塞发消息：仍以原 projectPath 继续。
        }
      }
      return effectiveProjectPath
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
        const effectiveProjectPath = await allocateWorkspace(conversation.id)
        await sendMessage(conversation.id, content, { ...options, projectPath: effectiveProjectPath })
      } catch (err) {
        const message =
          err instanceof Error ? err.message : '创建对话失败，请重试'
        showToast('error', message)
        console.error('[ChatInput] createConversation failed:', err)
      }
      return
    }

    // 已存在会话：若本地未选目录，补发一次回调给主进程（按会话 id 分配默认工作目录）。
    // allocateWorkspace 幂等：若主进程已有 projectRoot（用户手选），setSessionWorkspace 会直接返回现有 root，不改动。
    const effectiveProjectPath = await allocateWorkspace(conversationId)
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
        // setProjectPath syncs the chosen root to the main-process sandbox.
        // 切换文件夹后：清空当前会话回到空态，并重载新文件夹下的会话列表
        setProjectPath(result.path)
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
    setProjectPath('', { syncToMain: true })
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

  const systemLabel = currentSystem?.name ?? currentSystemCode

  return (
    <div className="shrink-0 border-t border-border bg-background px-4 pb-3 pt-2.5">
      <div className="mx-auto max-w-3xl">
        {/* ── Composer container ───────────────────────────────────────── */}
        <div
          className={cn(
            'rounded-2xl border border-border bg-card p-2 shadow-sm transition-colors',
            'focus-within:border-primary/50 focus-within:shadow-md'
          )}
        >
          <textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isInputDisabled}
            placeholder={isInputDisabled ? '正在生成回复…' : PLACEHOLDER}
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

              <button
                type="button"
                aria-label="上传文件"
                onClick={() => showToast('info', '文件上传开发中')}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Paperclip className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="上传图片"
                onClick={() => showToast('info', '图片上传开发中')}
                className="hidden h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:flex"
              >
                <ImageIcon className="h-4 w-4" />
              </button>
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
                      ? 'bg-primary text-primary-foreground shadow-sm hover:opacity-90'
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
          <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <span className="rounded-sm bg-muted px-1.5 py-px font-medium text-muted-foreground">
              {systemLabel}
            </span>
          </span>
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
