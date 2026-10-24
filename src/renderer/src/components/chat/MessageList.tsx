import {
  Fragment,
  type FC,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ArrowDown, MessageSquare } from 'lucide-react'
import { cn } from '@/utils/cn'
import { groupRunsByTurn } from '@/utils/subAgentRuns'
import { useConversationStore } from '@/stores/conversationStore'
import { useChatStore, useRun } from '@/stores/chatStore'
import { Spinner } from '@/components/ui'
import { MessageBubble, AgentRunBubble } from './MessageBubble'
import { StreamingMessage } from './StreamingMessage'
import { MessageNavigator, type NavigatorItem } from './MessageNavigator'
import { FileChangeCard } from './FileChangeCard'
import { ApprovalCard } from '@/components/tools/ApprovalCard'
import { splitRuns } from './StepTimeline'

export interface MessageListProps {
  /** Id of the active conversation. */
  conversationId: number
}

export const MessageList: FC<MessageListProps> = ({ conversationId }) => {
  const currentConversation = useConversationStore((s) => s.currentConversation)
  const isLoadingOlder = useConversationStore((s) => s.isLoadingOlder)
  const hasOlder = useConversationStore((s) => s.hasOlder)
  const olderError = useConversationStore((s) => s.olderError)
  const loadOlderMessages = useConversationStore((s) => s.loadOlderMessages)

  const run = useRun(conversationId)
  const isStreaming = run.isStreaming
  const streamingSteps = run.steps
  const streamingStatus = run.status

  // 文件变更汇总：
  //  - fileChanges      = 当前轮（末尾兜底卡 + 右栏 diff 默认数据）
  //  - fileChangesByTurn = 全部轮次（把卡片挂到「产生这些改动的那轮消息」下面）
  // 点卡片不弹浮层，而是把右侧展示栏切到该轮的 diff 视图（Trae / WorkBuddy 式）。
  const fileChanges = useConversationStore((s) => s.fileChanges)
  const fileChangesByTurn = useConversationStore((s) => s.fileChangesByTurn)
  // 子代理骨架（回放用）：随会话加载，任务结束时刷新
  const subAgentRuns = useConversationStore((s) => s.subAgentRuns)
  const openDiff = useChatStore((s) => s.openDiff)
  // 右栏是否正显示本次变更 —— 用于把汇总卡标成「已展开」。
  const previewOpen = useChatStore((s) => s.previewOpen)
  const previewView = useChatStore((s) => s.previewView)
  const diffSummary = useChatStore((s) => s.diffSummary)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const topSentinelRef = useRef<HTMLDivElement | null>(null)
  // 上滑加载历史前的 scrollHeight，用于前插内容后补回高度差（见下方 useLayoutEffect）。
  const prevScrollHeightRef = useRef<number | null>(null)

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

  // 星标轨的导航项 = 该会话**全部**用户消息，取自检查点（全量、不分页）。
  // 不用已加载消息：首屏 20 条里常常只有 1 条 user，那样星标只会剩一颗。
  const checkpoints = useConversationStore((s) => s.checkpoints)
  const loadCheckpoints = useConversationStore((s) => s.loadCheckpoints)
  useEffect(() => {
    if (conversationId > 0) void loadCheckpoints(conversationId)
  }, [conversationId, loadCheckpoints])

  // 赞/踩的选中态：与检查点一起按会话加载（失败静默，不打断会话）。
  const loadFeedbacks = useConversationStore((s) => s.loadFeedbacks)
  useEffect(() => {
    if (conversationId > 0) void loadFeedbacks(conversationId)
  }, [conversationId, loadFeedbacks])

  const navItems = useMemo(() => {
    const loadedIds = new Set(messages.map((m) => m.id))
    const users = checkpoints.filter(
      (c) => c.checkpointType === 'user_message' && c.messageId != null
    )
    // 只取当前活动分支：由「已加载消息命中的那个检查点」反推其 branchId。
    // 回溯过之后其他分支的用户消息也在检查点里，不筛会画出点不到的幽灵星标。
    const activeBranchId =
      users.find((c) => loadedIds.has(c.messageId as number))?.branchId ?? null

    const seen = new Set<number>()
    const out: NavigatorItem[] = []
    for (const c of users) {
      if ((c.branchId ?? null) !== (activeBranchId ?? null)) continue
      const id = c.messageId as number
      if (seen.has(id)) continue
      seen.add(id)
      out.push({
        id,
        label: c.label.replace(/^用户消息[:：]\s*/, '') || '用户消息',
      })
    }
    out.sort((a, b) => a.id - b.id)
    return out
  }, [checkpoints, messages])

  // The current turn is "live" from the moment the user sends a message until
  // the next message resets streaming state. While it's live, the assistant
  // side is rendered from the streaming bubble alone — the persisted copy of
  // that turn is excluded from the message list so we never show it twice and
  // the streaming bubble simply "定格" into the ended state instead of being
  // re-rendered from reloaded data.
  const liveTurnActive = streamingStatus !== 'idle'
  const showStreaming = liveTurnActive
  // 注意：任务到达终态后 status 会定格在 done / cancelled / error（刻意不回 idle，
  // 否则定格气泡会凭空消失），所以「文件变更卡是否该出现」不能用 !showStreaming
  // （它在定格态恒为 true，卡片将永远不显示），而要看推进位 isStreaming：
  // 推进中（含等待授权）隐藏，一到终态立即显示。
  const showFileChangeCard =
    !isStreaming && fileChanges != null && fileChanges.totalFiles > 0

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

  /**
   * 给每个列表项标上「第几轮」：第 N 个用户消息及其后的 run 属于第 N 轮。
   *
   * 主进程的追踪轮号与之一一对应（每次发消息前递增），据此就能把每轮的变更卡片
   * 挂到那轮消息下面，而不是永远只在列表末尾放一张。
   *
   * `userMessageId` 同时是子代理骨架的归属键（后端 sub_agent_run.user_message_id），
   * run 分组紧跟在自己的 user 消息之后，所以沿列表往下扫一遍即可拿到。
   */
  const itemsWithTurn = useMemo(() => {
    let turn = 0
    let lastUserId: number | null = null
    return displayItems.map((item) => {
      if (item.kind === 'user') {
        turn += 1
        lastUserId = item.message.id
      }
      return { item, turn, userMessageId: lastUserId }
    })
  }, [displayItems])

  /**
   * 子代理骨架按回合分组。
   *
   * 在这里分组而不是每个气泡里 filter，是为了让每个气泡拿到的数组**引用稳定**：
   * 否则每次渲染都是新数组，AgentRunBubble 的 useMemo 会全部失效、每次重算 agentMap。
   */
  const subAgentRunsByTurn = useMemo(() => groupRunsByTurn(subAgentRuns), [subAgentRuns])

  /** 列表最后一轮的轮号（用于判断末尾兜底卡是否还有必要）。 */
  const lastTurnNo =
    itemsWithTurn.length > 0 ? itemsWithTurn[itemsWithTurn.length - 1].turn : 0

  /**
   * 末尾兜底卡：任务刚结束、按轮数据还没回来时，先用当前轮汇总补一张，
   * 免得卡片在这段刷新窗口里空一下；按轮数据到位后自动让位。
   */
  const tailFallback =
    showFileChangeCard && lastTurnNo > 0 && fileChangesByTurn[lastTurnNo] == null
      ? fileChanges
      : null

  // 切换会话只清「视图态」（右栏选中项 + 滚动标志）：运行态已按会话隔离，
  // 不能再像以前那样 resetStreaming —— 那会把后台仍在跑的那一轮整个清掉。
  const clearInspectedStep = useChatStore((s) => s.clearInspectedStep)
  useEffect(() => {
    clearInspectedStep()
    setHasNewWhileAway(false)
    isNearBottomRef.current = true
    // 切会话时丢弃上一个会话遗留的滚动补偿基准，避免误锚到新会话。
    prevScrollHeightRef.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId])

  // 右栏产物卡片的定位请求：读者此刻明确要看某一步，自动贴底必须让位 ——
  // 否则流式内容一增长就会把刚滚过去的视口重新拽回底部。
  const stepFocus = useChatStore((s) => s.stepFocus)
  useEffect(() => {
    if (!stepFocus) return
    isNearBottomRef.current = false
    setIsNearBottom(false)
  }, [stepFocus])

  // 星标轨跳转命中高亮的用户消息。用 {id, nonce} 而非裸 id：连点同一颗星时 id 不变，
  // 状态没变化就不会重跑计时器，高亮会「不刷新」。nonce 保证每次点击都是新对象。
  const [highlightUser, setHighlightUser] = useState<{
    id: number
    nonce: number
  } | null>(null)
  useEffect(() => {
    if (!highlightUser) return
    const id = window.setTimeout(() => setHighlightUser(null), 1600)
    return () => window.clearTimeout(id)
  }, [highlightUser])

  const handleJumpToUser = useCallback(
    async (messageId: number) => {
      const scroller = scrollRef.current
      if (!scroller) return
      // 读者明确要看这条消息：退出自动贴底，别让新内容把视口拽走。
      isNearBottomRef.current = false
      setIsNearBottom(false)
      setHasNewWhileAway(false)

      const findAnchor = (): HTMLElement | null =>
        scroller.querySelector<HTMLElement>(`[data-user-key="${messageId}"]`)

      // 目标很可能落在尚未加载的历史页里（星标来自全量检查点，正文是分页的）。
      // 逐页往前加载直到锚点出现；每页加载后等一帧，让 React 把新消息提交进 DOM
      // 再查询，否则查到的永远是空。
      // 上限 40 页兜住异常：正常情况按页数就该命中，命中不了说明这条消息不在当前分支。
      let anchor = findAnchor()
      for (let i = 0; i < 40 && !anchor; i++) {
        const store = useConversationStore.getState()
        if (!store.hasOlder || store.isLoadingOlder) break
        await store.loadOlderMessages()
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve())
        )
        anchor = findAnchor()
      }
      if (!anchor) return

      anchor.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setHighlightUser((prev) => ({
        id: messageId,
        nonce: (prev?.nonce ?? 0) + 1,
      }))
    },
    []
  )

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

  // ── 历史前插时的滚动锚定 ────────────────────────────────────────────────
  // 加载更早的消息是在**顶部前插**内容：scrollTop 不变、上方却长高了，视口于是被
  // 「顶」下去，表现为刚加载完就跳到新一批消息的顶部，读者原本在看的那条消息被冲走。
  // 这里在触发加载前记下 scrollHeight，DOM 提交后再把高度差补回 scrollTop，
  // 让视觉位置钉在原来那条消息上。
  //
  // 只在读者已离开底部时锚定：贴底时应当继续跟随到最新消息，不该被前插内容钉住。
  const triggerLoadOlder = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    prevScrollHeightRef.current = el.scrollHeight
    void loadOlderMessages()
  }, [loadOlderMessages])

  useLayoutEffect(() => {
    const el = scrollRef.current
    const prev = prevScrollHeightRef.current
    if (!el || prev == null) return
    prevScrollHeightRef.current = null
    if (isNearBottomRef.current) return
    const delta = el.scrollHeight - prev
    if (delta > 0) {
      el.scrollTop += delta
    }
  }, [messages.length])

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
          triggerLoadOlder()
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
  }, [hasOlder, isLoadingOlder, triggerLoadOlder])

  // ── Empty state ────────────────────────────────────────────────────────
  // 空态（无消息且未流式）不在这里渲染：ChatView 会整块让给 <EmptyState />，
  // 并把输入框居中注入。MessageList 只在「有消息 / 正在流式」时被挂载。

  return (
    <div className="relative h-full">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        // px-6（两侧各 24px）是**正文两侧留白的下限**，也是右侧星标与正文的最小间距：
        // 正文列是 mx-auto max-w-3xl，宽度恒为 min(768, 可用宽 − 48)，故列外留白
        // = (可用宽 − 列宽)/2 ≥ 24px；而星标左缘距可用区右缘恒为 16px、文字右缘恒为
        // 列外留白 + 16px，两者相减**恰等于列外留白** —— 于是这条 padding 直接把
        // 「星标 ↔ 正文」的间距钉在 ≥24px，且窗口够宽时正文列仍是满 768、居中不变。
        className="h-full overflow-y-auto px-6"
      >
        {/* Top sentinel + load-older indicator */}
        <div ref={topSentinelRef} className="h-1 w-full" />

        {isLoadingOlder ? (
          <div className="flex items-center justify-center gap-2 py-3 text-xs text-muted-foreground">
            <Spinner size="sm" />
            <span>加载更早消息…</span>
          </div>
        ) : olderError ? (
          <div className="flex items-center justify-center gap-2 py-3 text-xs">
            <span className="text-muted-foreground">{olderError}</span>
            <button
              type="button"
              onClick={() => void loadOlderMessages()}
              className="rounded-md border border-border bg-card px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-accent/60"
            >
              重试
            </button>
          </div>
        ) : !hasOlder && hasMessages ? (
          <div className="flex items-center justify-center gap-1.5 py-3 text-xs text-muted-foreground">
            <MessageSquare className="h-3 w-3" />
            <span>没有更早的消息了</span>
          </div>
        ) : null}

        {/* Rendered messages。列宽由 ChatView 下发的 --nova-content-max 决定
              （宽屏放宽、窄屏仍是 768）；外层 px-6 的最小留白下限始终生效。 */}
        <div
          className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-4"
          style={{ maxWidth: 'var(--nova-content-max, 48rem)' }}
        >
          {itemsWithTurn.map(({ item, turn, userMessageId }) => {
            if (item.kind === 'user') {
              return (
                <MessageBubble
                  key={item.message.id}
                  message={item.message}
                  conversationId={conversationId}
                  highlighted={highlightUser?.id === item.message.id}
                />
              )
            }
            // 该轮的文件变更卡：紧跟在这轮最后一个 run 气泡下方。
            // 主进程按轮追踪，turn 与「第 N 个用户消息」一一对应。
            const turnSummary = fileChangesByTurn[turn]
            return (
              <Fragment key={`run-${item.runKey}`}>
                <AgentRunBubble
                  runKey={item.runKey}
                  messages={item.messages}
                  conversationId={conversationId}
                  subAgentRuns={
                    userMessageId != null ? subAgentRunsByTurn.get(userMessageId) : undefined
                  }
                />
                {turnSummary && turnSummary.totalFiles > 0 ? (
                  <FileChangeCard
                    summary={turnSummary}
                    onOpen={() => openDiff(turnSummary)}
                    active={
                      previewOpen && previewView === 'diff' && diffSummary === turnSummary
                    }
                  />
                ) : null}
              </Fragment>
            )
          })}

          {/* Virtual streaming message at the bottom */}
          {showStreaming ? (
            <StreamingMessage conversationId={conversationId} />
          ) : null}

          {/* 工具授权卡片：内联在对话流末尾（Trae 式），仅在等待授权时出现 */}
          <ApprovalCard conversationId={conversationId} />

          {/* 末尾兜底卡：只在「当前轮按轮数据还没到」时出现（见 tailFallback 注释）。
              常规情况下每轮的卡片已经挂在上面对应消息下方，这里不会重复渲染。 */}
          {tailFallback ? (
            <FileChangeCard
              summary={tailFallback}
              onOpen={() => openDiff(tailFallback)}
              active={previewOpen && previewView === 'diff' && diffSummary === tailFallback}
            />
          ) : null}
        </div>

        {/* Bottom anchor for auto-scroll */}
        <div ref={bottomRef} className="h-1 w-full" />
      </div>

      {/* 用户消息星标轨：贴在画布右侧固定距离、垂直居中。 */}
      <MessageNavigator
        key={conversationId}
        items={navItems}
        scrollRef={scrollRef}
        loadedCount={messages.length}
        onJump={handleJumpToUser}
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
