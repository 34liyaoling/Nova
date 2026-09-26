import { type FC, useCallback, useEffect, useState } from 'react'
import {
  ShieldQuestion,
  Wrench,
  RefreshCw,
  Code2,
  AppWindow,
  FolderSearch,
  Gamepad2,
  Terminal,
  History,
} from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useChatStore } from '@/stores/chatStore'
import { Button, Modal, Spinner } from '@/components/ui'
import { MessageList } from './MessageList'
import { ChatInput } from './ChatInput'
import { CheckpointList } from '@/components/workspace/CheckpointList'

/** Quick-start prompts shown in the empty state. Clicking fills the input. */
const QUICK_STARTS = [
  {
    label: '应用开发',
    icon: <AppWindow className="h-3.5 w-3.5" />,
    prompt: '帮我开发一个 Web 应用，包含完整的前后端实现。',
  },
  {
    label: '项目理解',
    icon: <FolderSearch className="h-3.5 w-3.5" />,
    prompt: '帮我理解当前项目的代码结构和业务逻辑。',
  },
  {
    label: '游戏创意',
    icon: <Gamepad2 className="h-3.5 w-3.5" />,
    prompt: '帮我设计并实现一个有趣的小游戏。',
  },
  {
    label: '工具脚本',
    icon: <Terminal className="h-3.5 w-3.5" />,
    prompt: '帮我编写一个实用的工具脚本。',
  },
]

export const ChatView: FC = () => {
  const currentConversation = useConversationStore((s) => s.currentConversation)
  const isLoadingDetail = useConversationStore((s) => s.isLoadingDetail)
  const refreshCurrentMessages = useConversationStore(
    (s) => s.refreshCurrentMessages
  )

  const pendingApproval = useChatStore((s) => s.pendingApproval)
  const submitApproval = useChatStore((s) => s.submitApproval)

  const conversationId = currentConversation?.id ?? 0
  const hasConversation = currentConversation !== null

  // Local state controlling the approval modal visibility.  We derive it
  // from the store's pendingApproval but also allow the user to dismiss it
  // without deciding (re-showing is handled by the store).
  const [approvalOpen, setApprovalOpen] = useState(false)

  // Local state controlling the checkpoint (回溯) panel visibility.
  const [checkpointOpen, setCheckpointOpen] = useState(false)

  useEffect(() => {
    setApprovalOpen(pendingApproval !== null)
  }, [pendingApproval])

  const handleApprove = useCallback(() => {
    if (!pendingApproval?.toolCallId) return
    void submitApproval(conversationId, pendingApproval.toolCallId, true)
    setApprovalOpen(false)
  }, [pendingApproval, submitApproval, conversationId])

  const handleReject = useCallback(() => {
    if (!pendingApproval?.toolCallId) return
    void submitApproval(conversationId, pendingApproval.toolCallId, false)
    setApprovalOpen(false)
  }, [pendingApproval, submitApproval, conversationId])

  const handleQuickStart = (prompt: string) => {
    window.dispatchEvent(new CustomEvent('nova:set-input', { detail: { value: prompt } }))
  }

  // ── Loading state ────────────────────────────────────────────────────
  if (isLoadingDetail) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <Spinner size="lg" />
        <span className="text-sm text-muted-foreground">加载对话…</span>
      </div>
    )
  }

  // ── No conversation selected ──────────────────────────────────────────
  if (!hasConversation) {
    return (
      <div className="flex h-full flex-col">
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-5 px-6 text-center">
          <div className="flex items-center gap-3 text-foreground">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Code2 className="h-6 w-6" />
            </span>
            <span className="text-2xl font-semibold">Code with Nova</span>
          </div>
          <p className="max-w-md text-sm leading-relaxed text-muted-foreground">
            一个本地优先的 AI 开发工作空间，帮你编写代码、调试 Bug、优化性能，
            交付生产级代码产物。
          </p>

          {/* Quick-start pills */}
          <div className="flex flex-wrap items-center justify-center gap-2">
            {QUICK_STARTS.map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => handleQuickStart(item.prompt)}
                className="flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent/50 hover:text-accent-foreground"
              >
                <span className="text-muted-foreground">{item.icon}</span>
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {/* Input is still shown so the user can start typing immediately */}
        <ChatInput conversationId={conversationId} />
      </div>
    )
  }

  // ── Active conversation ──────────────────────────────────────────────
  return (
    <div className="flex h-full flex-col">
      {/* Conversation header */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border bg-background px-4">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {currentConversation?.title ?? '对话'}
        </span>
        <button
          type="button"
          aria-label="历史检查点"
          title="历史检查点 / 回溯"
          onClick={() => setCheckpointOpen((v) => !v)}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-accent/60 hover:text-foreground ${
            checkpointOpen
              ? 'text-primary'
              : 'text-muted-foreground'
          }`}
        >
          <History className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label="刷新消息"
          onClick={() => void refreshCurrentMessages()}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>

      {conversationId > 0 && (
        <CheckpointList
          conversationId={conversationId}
          open={checkpointOpen}
          onOpenChange={setCheckpointOpen}
        />
      )}

      <div className="min-h-0 flex-1">
        <MessageList conversationId={conversationId} />
      </div>
      <ChatInput conversationId={conversationId} />

      {/* Approval dialog */}
      <Modal
        isOpen={approvalOpen && pendingApproval !== null}
        onClose={() => setApprovalOpen(false)}
        title="工具调用确认"
        size="md"
        closeOnOverlayClick={false}
      >
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Nova 希望执行以下工具调用，请确认是否允许。
          </p>
          <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/50 p-3">
            <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-accent-foreground" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-mono text-sm font-medium text-foreground">
                {pendingApproval?.toolName ?? 'tool'}
              </div>
              {pendingApproval?.arguments ? (
                <pre className="overflow-x-auto font-mono text-xs text-muted-foreground">
                  {typeof pendingApproval.arguments === 'object'
                    ? JSON.stringify(pendingApproval.arguments, null, 2)
                    : pendingApproval.arguments}
                </pre>
              ) : null}
              {pendingApproval?.message ? (
                <p className="text-xs text-muted-foreground">
                  {pendingApproval.message}
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={handleReject}>
              拒绝
            </Button>
            <Button variant="primary" onClick={handleApprove}>
              允许
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  )
}

export default ChatView
