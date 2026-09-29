import {
  Fragment,
  type FC,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ArrowDown, Loader2, MessageSquare, X } from 'lucide-react'
import { cn } from '@/utils/cn'
import { useConversationStore } from '@/stores/conversationStore'
import { useChatStore, type RetryNotice } from '@/stores/chatStore'
import { Spinner, showToast } from '@/components/ui'
import { IconCheckpointFork } from '@/components/icons/NovaIcons'
import { MessageBubble, AgentRunBubble } from './MessageBubble'
import { StreamingMessage } from './StreamingMessage'
import { EmptyState } from './EmptyState'
import { FileChangeCard } from './FileChangeCard'
import { ApprovalCard } from '@/components/tools/ApprovalCard'
import { FileDiffPanel } from './FileDiffPanel'
import { splitRuns } from './StepTimeline'

export interface MessageListProps {
  /** Id of the active conversation. */
  conversationId: number
}

/**
 * 重试后的分支提示条 —— 挂在被重试的那条用户消息下方，也就是原失败回合原先占的位置。
 *
 * 失败回合没有丢：重试开的是新分支，界面只渲染当前 HEAD 那条路径，兄弟分支上的
 * 失败过程就「凭空消失」了。这里把它的去向说清楚，并给一个来回切的入口 ——
 * 想核对失败原因时能切回去，想看重试结果时再切回来。
 */
const RetryNoticeBar: FC<{ notice: RetryNotice }> = ({ notice }) => {
  const isStreaming = useChatStore((s) => s.isStreaming)
  const toggleRetryBranch = useChatStore((s) => s.toggleRetryBranch)
  const dismissRetryNotice = useChatStore((s) => s.dismissRetryNotice)
  const [switching, setSwitching] = useState(false)

  const viewingFailed = notice.viewing === 'failed'
  // 「回到重试结果」要知道对面那条分支的 id；流刚结束时尚未回查到，此时只能单向切
  const canSwitch = viewingFailed ? notice.retryBranchId !== undefined : true

  const handleSwitch = useCallback(async () => {
    setSwitching(true)
    try {
      await toggleRetryBranch()
    } catch {
      showToast('error', '切换分支失败，请重试')
    } finally {
      setSwitching(false)
    }
  }, [toggleRetryBranch])

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-sunken px-2.5 py-1.5 text-xs">
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <IconCheckpointFork className="h-3.5 w-3.5 shrink-0" />
        {viewingFailed
          ? `正在查看原失败回合，重试结果保留在「${notice.retryBranchLabel ?? '另一分支'}」`
          : `重试前的失败回合已存进「${notice.failedBranchLabel}」，没有丢失`}
      </span>
      <button
        type="button"
        onClick={() => void handleSwitch()}
        disabled={switching || isStreaming || !canSwitch}
        className="flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-xs text-foreground transition-colors duration-fast ease-standard hover:border-primary/40 hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {switching ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
        {viewingFailed ? '回到重试结果' : '查看原失败回合'}
      </button>
      <button
        type="button"
        onClick={dismissRetryNotice}
        aria-label="收起分支提示"
        className="ml-auto flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors duration-fast ease-standard hover:bg-accent/50 hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

export const MessageList: FC<MessageListProps> = ({ conversationId }) => {
  const currentConversation = useConversationStore((s) => s.currentConversation)
  const isLoadingOlder = useConversationStore((s) => s.isLoadingOlder)
  const hasOlder = useConversationStore((s) => s.hasOlder)
  const loadOlderMessages = useConversationStore((s) => s.loadOlderMessages)

  const isStreaming = useChatStore((s) => s.isStreaming)
  const streamingSteps = useChatStore((s) => s.streamingSteps)
  const streamingStatus = useChatStore((s) => s.streamingStatus)
  // 重试留下的分支提示（有则挂在对应那条用户消息下方，见 RetryNoticeBar）
  const retryNotice = useChatStore((s) => s.retryNotice)

  // 文件变更汇总（第 3 步）：任务结束后由 store 拉取，渲染在消息流末尾。
  const fileChanges = useConversationStore((s) => s.fileChanges)
  const [diffOpen, setDiffOpen] = useState(false)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const topSentinelRef = useRef<HTMLDivElement | null>(null)

  // Track whether the user is near the bottom so we only auto-scroll
  // when they're following the conversation.
  const [isNearBottom, setIsNearBottom] = useState(true)
  // 「是否贴底」的实时镜像：内容增长类的 effect 只该看内容变没变，不该把
  // isNearBottom 当成依赖 —— 否则读者单纯往上滚一下就会重跑 effect，把
  // 「有新内容」点亮，而那时其实没有任何新内容到达。
  const isNearBottomRef = useRef(true)
  // 读者主动离开底部后又有新内容到达 —— 用来点亮「回到底部」按钮上的新内容提示。
  const [hasNewWhileAway, setHasNewWhileAway] = useState(false)

  const messages = currentConversation?.messages ?? []
  const items = useMemo(() => splitRuns(messages), [messages])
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
    setHasNewWhileAway(false)
    isNearBottomRef.current = true
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId])

  // ── Auto-scroll to bottom when new content arrives ────────────────────
  // 流式期间跟随用「瞬时贴底」：直接赋值 scrollTop，一帧一次、不会像反复启动的
  // smooth 滚动那样互相打断。平滑滚动只留给用户主动点击「回到底部」。
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [])

  const smoothScrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [])

  // 跟随：只在内容增长时重跑，是否贴底从 ref 读，避免「往上滚」本身触发跟滚。
  useEffect(() => {
    if (isNearBottomRef.current) {
      scrollToBottom()
    }
    // Re-run whenever messages change or streaming content grows.
  }, [messages.length, streamingSteps, isStreaming, scrollToBottom])

  // 提示：同样只看内容增长。读者已经移开视线（ref 为 false）时，新内容只在按钮上
  // 做提示，不抢滚动权。
  useEffect(() => {
    if (!isNearBottomRef.current) {
      setHasNewWhileAway(true)
    }
  }, [messages.length, streamingSteps, isStreaming])

  // ── Scroll handler to track proximity to bottom and trigger load-older ─
  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return

    const distanceFromBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom < 120
    setIsNearBottom(nearBottom)
    isNearBottomRef.current = nearBottom
    // 读者自己滚回底部时也要清掉提示，否则会一直挂着。
    if (nearBottom) setHasNewWhileAway(false)
  }, [])

  const handleBackToBottom = useCallback(() => {
    setHasNewWhileAway(false)
    setIsNearBottom(true)
    isNearBottomRef.current = true
    smoothScrollToBottom()
  }, [smoothScrollToBottom])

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
  // 与「未选中会话」共用同一个空态组件：空状态只该有一种面孔。此前这里另有一套
  // 「开始新的对话」+「在下方输入框中输入你的问题」，与 ChatView 那套互相冲突，
  // 用户看到哪一套取决于有没有选中会话。
  if (!hasMessages && !showStreaming) {
    return (
      <div className="flex h-full flex-col">
        <EmptyState />
      </div>
    )
  }

  return (
    <div className="relative h-full">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="h-full overflow-y-auto"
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
              <Fragment key={item.message.id}>
                <MessageBubble message={item.message} />
                {/* 重试提示条就挂在被重试的那条用户消息下方，即原失败回合原先的位置 */}
                {retryNotice &&
                retryNotice.conversationId === conversationId &&
                retryNotice.userMessageId === item.message.id ? (
                  <RetryNoticeBar notice={retryNotice} />
                ) : null}
              </Fragment>
            ) : (
              <AgentRunBubble
                key={`run-${item.runKey}`}
                runKey={item.runKey}
                messages={item.messages}
              />
            )
          )}

          {/* Virtual streaming message at the bottom */}
          {showStreaming ? (
            <StreamingMessage conversationId={conversationId} />
          ) : null}

          {/* 工具授权卡片：内联在对话流末尾（Trae 式），仅在等待授权时出现 */}
          <ApprovalCard conversationId={conversationId} />

          {/* 任务结束的文件变更汇总卡（紧跟最后一条消息下方，点击打开右侧 diff 面板） */}
          {!showStreaming && fileChanges && fileChanges.totalFiles > 0 ? (
            <FileChangeCard
              summary={fileChanges}
              onOpen={() => setDiffOpen(true)}
            />
          ) : null}
        </div>

        {/* Bottom anchor for auto-scroll */}
        <div ref={bottomRef} className="h-1 w-full" />
      </div>

      {/* 右侧双栏 diff 面板：覆盖层，放在外层定位容器里，覆盖可视区域而非随内容滚走 */}
      <FileDiffPanel
        open={diffOpen}
        summary={fileChanges}
        onClose={() => setDiffOpen(false)}
      />

      {/* 「回到底部」：仅在读者离开底部时出现；点它才用平滑滚动，并清掉新内容提示 */}
      {!isNearBottom ? (
        <div className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2">
          <button
            type="button"
            onClick={handleBackToBottom}
            aria-label="回到最新消息"
            title="回到最新消息"
            className="motion-pop-in flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs text-foreground shadow-elevation-2 transition-colors duration-fast ease-standard hover:border-primary/40 hover:bg-accent/50"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            {hasNewWhileAway ? (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
            ) : null}
            {hasNewWhileAway ? '有新内容' : '回到底部'}
          </button>
        </div>
      ) : null}
    </div>
  )
}

export default MessageList
