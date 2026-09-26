import {
  type FC,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Sparkles, MessageSquare } from 'lucide-react'
import { cn } from '@/utils/cn'
import type { Message } from '@shared/types'
import { useConversationStore } from '@/stores/conversationStore'
import { useChatStore } from '@/stores/chatStore'
import { Spinner } from '@/components/ui'
import { MessageBubble, AgentRunBubble } from './MessageBubble'
import { StreamingMessage } from './StreamingMessage'
import { FileChangeCard } from './FileChangeCard'
import { FileDiffPanel } from './FileDiffPanel'

export interface MessageListProps {
  /** Id of the active conversation. */
  conversationId: number
}

/**
 * A display item in the conversation list:
 *  - a single user message bubble, or
 *  - an entire agent run (consecutive assistant + tool messages) rendered as
 *    ONE continuous timeline.
 */
type ListItem =
  | { kind: 'user'; message: Message }
  | { kind: 'agent'; messages: Message[] }

/**
 * Build display items from the raw message list. Every assistant / tool message
 * between two user messages is folded into a single agent run so the whole
 * 思考 → 执行 → 回答 cycle shares one vertical timeline. A user message always
 * starts a fresh boundary.
 */
function buildRunItems(messages: Message[]): ListItem[] {
  const items: ListItem[] = []
  let run: Message[] | null = null

  const flush = () => {
    if (run && run.length > 0) {
      items.push({ kind: 'agent', messages: run })
      run = null
    }
  }

  for (const m of messages) {
    if (m.role === 'user') {
      flush()
      items.push({ kind: 'user', message: m })
    } else if (m.role !== 'system') {
      // assistant or tool → belongs to the current agent run.
      if (run === null) run = []
      run.push(m)
    }
  }

  flush()
  return items
}

export const MessageList: FC<MessageListProps> = ({ conversationId }) => {
  const currentConversation = useConversationStore((s) => s.currentConversation)
  const isLoadingOlder = useConversationStore((s) => s.isLoadingOlder)
  const hasOlder = useConversationStore((s) => s.hasOlder)
  const loadOlderMessages = useConversationStore((s) => s.loadOlderMessages)

  const isStreaming = useChatStore((s) => s.isStreaming)
  const streamingSteps = useChatStore((s) => s.streamingSteps)
  const streamingStatus = useChatStore((s) => s.streamingStatus)

  // 文件变更汇总（第 3 步）：任务结束后由 store 拉取，渲染在消息流末尾。
  const fileChanges = useConversationStore((s) => s.fileChanges)
  const [diffOpen, setDiffOpen] = useState(false)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const topSentinelRef = useRef<HTMLDivElement | null>(null)

  // Track whether the user is near the bottom so we only auto-scroll
  // when they're following the conversation.
  const [isNearBottom, setIsNearBottom] = useState(true)

  const messages = currentConversation?.messages ?? []
  const items = useMemo(() => buildRunItems(messages), [messages])
  const hasMessages = messages.length > 0

  // The current turn is "live" from the moment the user sends a message until
  // the next message resets streaming state. While it's live, the assistant
  // side is rendered from the streaming bubble alone — the persisted copy of
  // that turn is excluded from the message list so we never show it twice and
  // the streaming bubble simply "定格" into the ended state instead of being
  // re-rendered from reloaded data.
  const liveTurnActive = streamingStatus !== 'idle'
  const showStreaming = liveTurnActive

  const displayItems = useMemo(() => {
    if (!liveTurnActive) return items
    // Keep only messages up to (and including) the last user message; the
    // trailing agent run is owned by the streaming bubble for now.
    let lastUserIdx = -1
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === 'user') lastUserIdx = i
    }
    return lastUserIdx >= 0 ? items.slice(0, lastUserIdx + 1) : []
  }, [items, liveTurnActive])

  // When switching to a different conversation, drop any leftover live-turn
  // state from the previous one so the newly selected conversation renders its
  // persisted runs correctly (and the old streaming steps aren't shown).
  const resetStreaming = useChatStore((s) => s.resetStreaming)
  useEffect(() => {
    resetStreaming()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId])

  // ── Auto-scroll to bottom when new content arrives ────────────────────
  const scrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [])

  useEffect(() => {
    if (isNearBottom) {
      scrollToBottom()
    }
    // Re-run whenever messages change or streaming content grows.
  }, [messages.length, streamingSteps, isStreaming, isNearBottom, scrollToBottom])

  // ── Scroll handler to track proximity to bottom and trigger load-older ─
  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return

    const distanceFromBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight
    setIsNearBottom(distanceFromBottom < 120)
  }, [])

  // ── Infinite scroll to top via IntersectionObserver ───────────────────
  useEffect(() => {
    const sentinel = topSentinelRef.current
    const root = scrollRef.current
    if (!sentinel || !root) return

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry.isIntersecting && hasOlder && !isLoadingOlder) {
          void loadOlderMessages()
        }
      },
      {
        root,
        rootMargin: '0px',
        threshold: 0,
      }
    )

    observer.observe(sentinel)
    return () => {
      observer.disconnect()
    }
  }, [hasOlder, isLoadingOlder, loadOlderMessages])

  // ── Empty state ────────────────────────────────────────────────────────
  if (!hasMessages && !showStreaming) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-accent/15 text-accent-foreground">
          <Sparkles className="h-7 w-7" />
        </div>
        <div className="space-y-1">
          <h2 className="font-sans text-lg font-medium text-foreground">
            开始新的对话
          </h2>
          <p className="max-w-sm text-sm text-muted-foreground">
            在下方输入框中输入你的问题，Nova 将为你解答。
          </p>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="relative h-full overflow-y-auto"
    >
      {/* Top sentinel + load-older indicator */}
      <div ref={topSentinelRef} className="h-1 w-full" />

      {isLoadingOlder ? (
        <div className="flex items-center justify-center gap-2 py-3 text-xs text-muted-foreground">
          <Spinner size="sm" />
          <span>加载更早消息…</span>
        </div>
      ) : !hasOlder && hasMessages ? (
        <div className="flex items-center justify-center gap-1.5 py-3 text-xs text-muted-foreground">
          <MessageSquare className="h-3 w-3" />
          <span>没有更早的消息了</span>
        </div>
      ) : null}

      {/* Rendered messages */}
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-4">
        {displayItems.map((item) =>
          item.kind === 'user' ? (
            <MessageBubble key={item.message.id} message={item.message} />
          ) : (
            <AgentRunBubble
              key={`run-${item.messages[0]?.id ?? 'x'}`}
              messages={item.messages}
            />
          )
        )}

        {/* Virtual streaming message at the bottom */}
        {showStreaming ? (
          <StreamingMessage conversationId={conversationId} />
        ) : null}

        {/* 任务结束的文件变更汇总卡（紧跟最后一条消息下方，点击打开右侧 diff 面板） */}
        {!showStreaming && fileChanges && fileChanges.totalFiles > 0 ? (
          <FileChangeCard
            summary={fileChanges}
            onOpen={() => setDiffOpen(true)}
          />
        ) : null}
      </div>

      {/* 右侧双栏 diff 面板（覆盖层，absolute 于消息列表容器） */}
      <FileDiffPanel
        open={diffOpen}
        summary={fileChanges}
        onClose={() => setDiffOpen(false)}
      />

      {/* Bottom anchor for auto-scroll */}
      <div ref={bottomRef} className="h-1 w-full" />
    </div>
  )
}

export default MessageList
