import { type FC, useMemo, useState } from 'react'
import { RefreshCw, History } from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { Spinner } from '@/components/ui'
import { parseToolCalls, FILE_PATH_TOOLS } from '@/utils/toolCalls'
import { MessageList } from './MessageList'
import { ChatInput } from './ChatInput'
import { EmptyState } from './EmptyState'
import { CheckpointList } from '@/components/workspace/CheckpointList'

export const ChatView: FC = () => {
  const currentConversation = useConversationStore((s) => s.currentConversation)
  const isLoadingDetail = useConversationStore((s) => s.isLoadingDetail)
  const refreshCurrentMessages = useConversationStore(
    (s) => s.refreshCurrentMessages
  )

  const conversationId = currentConversation?.id ?? 0
  const hasConversation = currentConversation !== null

  // Local state controlling the checkpoint (回溯) panel visibility.
  const [checkpointOpen, setCheckpointOpen] = useState(false)

  // 会话级统计：原先独占右栏一个 Tab，现在压成标题旁的一行。
  // 右栏改成步骤检视器后，这些数字没有别的地方可放，而它们恰恰是「这轮到底是
  // 聊天还是干活」的最短回答。
  const messages = currentConversation?.messages
  const stats = useMemo(() => {
    const list = messages ?? []
    let tools = 0
    let files = 0
    let interrupted = 0
    for (const m of list) {
      if (m.status === 'interrupted') interrupted++
      if (m.role === 'assistant' && m.toolCalls) {
        const calls = parseToolCalls(m.toolCalls)
        tools += calls.length
        files += calls.filter((c) => FILE_PATH_TOOLS.has(c.name)).length
      }
    }
    return { count: list.length, tools, files, interrupted }
  }, [messages])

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
      // 新建任务：上方是空态版面（可独立滚动），下方是**停靠在画布底部**的输入框。
      // 空态不再把输入框摆到版面中部 —— 那样「新建态」与「会话态」就是两个不同的
      // 输入框位置，用户每开一个新任务都要重新找一次；统一停底后，输入框在整个
      // 应用里只有一个位置。
      <div className="flex h-full flex-col">
        <EmptyState animate />
        <ChatInput conversationId={conversationId} />
      </div>
    )
  }

  // ── Active conversation ──────────────────────────────────────────────
  return (
    <div className="flex h-full flex-col">
      {/* Conversation header */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border bg-card px-4">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
        {/* display 位：会话标题是这份「文档」的标题，提到 16px + 衬线。
            未提到 18px —— 它在 44px 工具条里、右侧还有两个图标按钮，再大就臃肿。 */}
        <span className="min-w-0 flex-1 truncate font-serif text-base font-semibold text-foreground">
          {currentConversation?.title ?? '对话'}
        </span>
        {/* 统计：窄窗口下让位给标题（等宽数字，免得数字变化时抖动） */}
        {stats.count > 0 ? (
          <span className="hidden shrink-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground lg:flex">
            <span>{stats.count} 条消息</span>
            <span className="text-muted-foreground/40">·</span>
            <span>{stats.tools} 个工具</span>
            <span className="text-muted-foreground/40">·</span>
            <span>{stats.files} 个文件</span>
            {stats.interrupted > 0 ? (
              <>
                <span className="text-muted-foreground/40">·</span>
                <span className="text-yellow-600 dark:text-yellow-500">
                  {stats.interrupted} 次中断
                </span>
              </>
            ) : null}
          </span>
        ) : null}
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
    </div>
  )
}

export default ChatView
