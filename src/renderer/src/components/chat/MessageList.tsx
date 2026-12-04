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
import { useConversationStore, hasLandedAnswer } from '@/stores/conversationStore'
import { useRunSelector } from '@/stores/chatStore'
import { usePreviewStore } from '@/stores/previewStore'
import { Spinner } from '@/components/ui'
import { MessageBubble, AgentRunBubble } from './MessageBubble'
import { StreamingMessage } from './StreamingMessage'
import { ContextCompactionNotice } from './ContextCompactionNotice'
import { MessageNavigator, type NavigatorItem } from './MessageNavigator'
import { FileChangeCard } from './FileChangeCard'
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
  // 压缩锚：刷新后由会话详情带回，流式期间由 compaction 事件当场写入。
  // 提示固定插在「被摘要覆盖的最后一条消息」之后，而不是跟着流式气泡漂到末尾。
  const compactionAnchor = useConversationStore((s) => s.compactionAnchor)

  // 逐字段订阅运行态。
  // `steps` 是唯一必须跟分片走的字段：它是自动贴底的触发信号（新内容到达 = 新数组）。
  // 在这个前提下重渲染不可避免，所以真正的成本控制落在下面两件事上：
  // 1) `itemsWithTurn` 依赖 `displayItems` 而非 steps，流式期间不会重算；
  // 2) 气泡组件自身 memo 化，300 条历史消息不会因为末尾一个 token 全部重渲染。
  const streamingSteps = useRunSelector(conversationId, (run) => run.steps)
  const isStreaming = useRunSelector(conversationId, (run) => run.isStreaming)
  const streamingStatus = useRunSelector(conversationId, (run) => run.status)
  const runDoneMessageId = useRunSelector(conversationId, (run) => run.doneMessageId)

  // 文件变更汇总：
  //  - fileChanges            = 当前轮（末尾兜底卡 + 右栏 diff 默认数据，带正文）
  //  - fileChangesByTurn      = 各轮元数据，键是**用户消息 id**（不带正文）
  //  - fileChangesLegacyTurns = 升级前的历史数据，键是旧的序数轮号
  // 点卡片不弹浮层，而是把右侧展示栏切到该轮的 diff 视图（Trae / WorkBuddy 式）。
  const fileChanges = useConversationStore((s) => s.fileChanges)
  const fileChangesByTurn = useConversationStore((s) => s.fileChangesByTurn)
  const fileChangesLegacyTurns = useConversationStore((s) => s.fileChangesLegacyTurns)
  const openTurnDiff = useConversationStore((s) => s.openTurnDiff)
  // 子代理骨架（回放用）：随会话加载，任务结束时刷新
  const subAgentRuns = useConversationStore((s) => s.subAgentRuns)
  const openDiff = usePreviewStore((s) => s.openDiff)
  // 右栏是否正显示本次变更 —— 用于把汇总卡标成「已展开」。
  const previewOpen = usePreviewStore((s) => s.previewOpen)
  const previewView = usePreviewStore((s) => s.previewView)
  const diffTurnKey = usePreviewStore((s) => s.diffTurnKey)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const topSentinelRef = useRef<HTMLDivElement | null>(null)
  // 消息内容列：用于观察「提交之后还在长高」的高度变化（见下方 ResizeObserver）。
  const contentRef = useRef<HTMLDivElement | null>(null)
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
  //
  // 例外（正常完成的回合）：落库副本一旦进列表，就让持久化回合立刻接管。
  // 理由有两个，都跟「结束之后」有关：
  //  1) 复制 / 消耗明细 / 由 AI 生成这些操作条只挂在持久化助手上，流式气泡定格态
  //     不渲染它们 —— 只认运行态的话，用户要等到发下一条消息才能看到；
  //  2) 接管判据用 hasLandedAnswer（与解封运行态同源），所以即使解封链路晚到
  //     一步，界面也不会出现「气泡还定格、消息已经落库」的两套状态并存。
  // 中断 / 出错不接管：那时气泡还要承载「继续」，且停止时的过程态比折叠后的回放更有信息量。
  //
  // 判据用「后端下发的回答 id 是否已在列表里」而不是「最后一条 user 之后有没有 assistant」：
  // 工具密集的一轮会产出几十条消息，而每页只有 20 条，最后一页里常常一条 user 都没有 ——
  // 旧判据在那时会误判「没落库」，界面就永远停在定格气泡上，表现为「概率性地要发下一条才出现」。
  const persistedAnswerReady = useMemo(
    () => streamingStatus === 'done' && hasLandedAnswer(messages, runDoneMessageId),
    [streamingStatus, messages, runDoneMessageId]
  )
  const liveTurnActive = streamingStatus !== 'idle' && !persistedAnswerReady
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

  /**
   * 给每个列表项标上归属：`userMessageId` = 它前面最近的那条用户消息。
   *
   * <p><b>不再用「页内第几个用户消息」当轮号</b>：消息是分页的（每页 20 条），
   * 那个计数与主进程存的轮号根本没有对应关系 —— 历史会话最新页只有 1 条 user 时，
   * 绝对第 7 轮会被算成第 1 轮；单轮工具调用超过 20 条时最新页里甚至没有 user，
   * 卡片直接不显示。消息 id 才是稳定的归属键。</p>
   *
   * `turnNo` 只为兼容升级前的历史数据（那时存的是序数轮号）保留。
   *
   * `userMessageId` 同时是子代理骨架的归属键（后端 sub_agent_run.user_message_id），
   * run 分组紧跟在自己的 user 消息之后，所以沿列表往下扫一遍即可拿到。
   */
  const itemsWithTurn = useMemo(() => {
    let turnNo = 0
    let lastUserId: number | null = null
    const rows = displayItems.map((item) => {
      if (item.kind === 'user') {
        turnNo += 1
        lastUserId = item.message.id
      }
      return { item, turnNo, userMessageId: lastUserId }
    })
    // 同一轮被「继续」拆成多段 run 时，卡片只该挂一次（挂在该轮最后一段下面），
    // 否则一条用户消息下面会重复出现好几张一模一样的「n 个文件已更改」。
    return rows.map((row, idx) => {
      const next = rows[idx + 1]
      const isLastOfTurn =
        !next || next.item.kind === 'user' || next.userMessageId !== row.userMessageId
      return { ...row, isLastOfTurn }
    })
  }, [displayItems])

  /**
   * 子代理骨架按回合分组。
   *
   * 在这里分组而不是每个气泡里 filter，是为了让每个气泡拿到的数组**引用稳定**：
   * 否则每次渲染都是新数组，AgentRunBubble 的 useMemo 会全部失效、每次重算 agentMap。
   */
  const subAgentRunsByTurn = useMemo(() => groupRunsByTurn(subAgentRuns), [subAgentRuns])

  /**
   * 末尾兜底卡：当前这一轮的任务刚结束、但它的 run 因为「定格气泡」还没进列表
   * （`liveTurnActive` 时 displayItems 会把最后一段 run 裁掉），因此没有位置挂卡片。
   *
   * 这里补一张挂在本轮用户消息 id 上 —— 优先用按轮元数据（归属明确），
   * 元数据还没回来时先用当前轮汇总顶着；两者都没有就不显示。
   * 一旦后面的 run 真的渲染出来了（liveTurnActive 结束），改由 run 下方的卡片承接。
   */
  const lastUserMessageId = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'user') return it.message.id
    }
    return null
  }, [items])

  /**
   * 最后一轮的卡片是否已经真的渲染出来 —— 「run 有了」还不够，还得有可挂的数据。
   *
   * <p>任务刚结束、消息还没刷新回来时，页面上呈现的是本地临时用户消息（负数 id），
   * 按这个 id 取 by-turn 一定取不到：run 气泡在、卡片却没了。只有把「run 在 + 数据在」
   * 两件事都满足才算渲染完成，末尾兜底卡才知道该不该出手（否则会出现重复卡片）。</p>
   */
  const lastTurnCardRendered = useMemo(() => {
    if (lastUserMessageId == null) return false
    const rows = itemsWithTurn.filter(
      (it) =>
        it.item.kind !== 'user' &&
        it.userMessageId === lastUserMessageId &&
        it.isLastOfTurn
    )
    if (rows.length === 0) return false
    if ((fileChangesByTurn[lastUserMessageId]?.totalFiles ?? 0) > 0) return true
    const turnNo = rows[rows.length - 1].turnNo
    return (fileChangesLegacyTurns[turnNo]?.totalFiles ?? 0) > 0
  }, [itemsWithTurn, lastUserMessageId, fileChangesByTurn, fileChangesLegacyTurns])

  const tailFallback = useMemo(() => {
    if (lastTurnCardRendered || isStreaming) return null
    // 页面里有本轮用户消息时优先用按轮元数据（归属明确）
    const byTurn = lastUserMessageId != null ? fileChangesByTurn[lastUserMessageId] : undefined
    if (byTurn && byTurn.totalFiles > 0) {
      return {
        summary: byTurn,
        turnKey: `m:${lastUserMessageId}`,
        userMessageId: lastUserMessageId,
      }
    }
    // 页面里根本没有本轮用户消息（单轮消息数超过一页，被分页截到了下一页）时，
    // 用户消息 id 无从得知 —— 但文件确实改了，仍要用「当前轮」汇总补一张卡。
    // 也覆盖「刚结束、消息还没刷新回来」的瞬间：那时页面上是本地的负数临时 id，
    // 按 id 去取一定取不到，所以这里统一走「直接把这汇总交给右栏」的路径。
    if (fileChanges && fileChanges.totalFiles > 0) {
      return {
        summary: fileChanges,
        turnKey: lastUserMessageId != null ? `m:${lastUserMessageId}` : null,
        userMessageId: null,
      }
    }
    return null
  }, [
    lastTurnCardRendered,
    isStreaming,
    lastUserMessageId,
    fileChangesByTurn,
    fileChanges,
  ])

  // 切换会话只清「视图态」（右栏选中项 + 滚动标志）：运行态已按会话隔离，
  // 不能再像以前那样 resetStreaming —— 那会把后台仍在跑的那一轮整个清掉。
  const clearInspectedStep = usePreviewStore((s) => s.clearInspectedStep)
  useEffect(() => {
    clearInspectedStep()
    setHasNewWhileAway(false)
    isNearBottomRef.current = true
    // 切会话时丢弃上一个会话遗留的滚动补偿基准，避免误锚到新会话。
    prevScrollHeightRef.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId])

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

  // 内容/视口尺寸变化时补一次贴底。
  //
  // 为什么单靠上面的 effect 不够：DOM 提交时的高度不等于最终高度。静态渲染里的
  // 代码高亮、图片、KaTeX、卡片展开、以及「流式气泡换成落库消息」的重排，都会在
  // commit **之后**才把内容撑高。上面那次赋值因此落在长高之前，之后没有新的
  // messages.length / steps 变化来重试，视口就停在离底部一段距离的地方不动了。
  // ResizeObserver 按布局后的真实高度回调，正好补这个缺口。
  //
  // 仍然只在读者贴底时才动：ref 是「读者意图」的镜像，离开底部后任何尺寸变化都不抢滚动权。
  useEffect(() => {
    const scroller = scrollRef.current
    const content = contentRef.current
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return
    const stick = (): void => {
      if (!isNearBottomRef.current) return
      scroller.scrollTop = scroller.scrollHeight
    }
    const observer = new ResizeObserver(stick)
    observer.observe(content)
    // 视口本身也会变（窗口缩放、输入框/浮层挤压）：贴底时高度变了也要重新贴底。
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [conversationId])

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
          ref={contentRef}
          className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-4"
          style={{ maxWidth: 'var(--nova-content-max, 48rem)' }}
        >
          {itemsWithTurn.map(({ item, turnNo, userMessageId, isLastOfTurn }) => {
            // 提示插在锚点消息之后。锚可能落在尚未加载的历史页里（分页裁剪），
            // 那种情况下先不显示 —— 往上翻到那条消息时它会自然出现。
            const endId =
              item.kind === 'user'
                ? item.message.id
                : item.messages[item.messages.length - 1]?.id
            const compactionNotice =
              compactionAnchor && endId === compactionAnchor.boundaryMessageId ? (
                <ContextCompactionNotice
                  foldedRounds={compactionAnchor.foldedRounds}
                  at={Date.parse(compactionAnchor.at) || Date.now()}
                />
              ) : null
            if (item.kind === 'user') {
              return (
                <Fragment key={item.message.id}>
                  <MessageBubble
                    message={item.message}
                    conversationId={conversationId}
                    highlighted={highlightUser?.id === item.message.id}
                  />
                  {compactionNotice}
                </Fragment>
              )
            }
            // 该轮的文件变更卡：紧跟在这轮最后一个 run 气泡下方。
            // 归属按**用户消息 id**取（新数据）；老数据只有序数轮号，走 legacy 表。
            const byMessage = userMessageId != null ? fileChangesByTurn[userMessageId] : undefined
            const legacy = byMessage == null && turnNo > 0 ? fileChangesLegacyTurns[turnNo] : undefined
            const turnSummary = byMessage ?? legacy
            const turnKey = byMessage != null ? `m:${userMessageId}` : `t:${turnNo}`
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
                {isLastOfTurn && turnSummary && turnSummary.totalFiles > 0 ? (
                  <FileChangeCard
                    summary={turnSummary}
                    onOpen={() =>
                      // 按轮元数据不带正文：点开时补取那一轮的完整明细再交给右栏。
                      // 老数据（只有序数轮号）走 legacyTurn。
                      byMessage != null
                        ? void openTurnDiff(conversationId, userMessageId, null)
                        : void openTurnDiff(conversationId, null, turnNo)
                    }
                    active={
                      previewOpen && previewView === 'diff' && diffTurnKey === turnKey
                    }
                  />
                ) : null}
                {compactionNotice}
              </Fragment>
            )
          })}

          {/* Virtual streaming message at the bottom */}
          {showStreaming ? (
            <StreamingMessage conversationId={conversationId} />
          ) : null}

          {/*
            工具授权卡片已移到 ChatView 的浮层（贴在输入框上方）。
            放这儿会随消息一起滚走 —— 而授权是"必须马上处理"的东西，不能滚出视口。
          */}

          {/* 末尾兜底卡：本轮 run 还没进列表（定格气泡），或按轮数据尚未到位时，
              先在本轮用户消息下面补一张。常规情况下每轮的卡片已经挂在对应 run 下方，
              这里不会重复渲染。 */}
          {tailFallback ? (
            <FileChangeCard
              summary={tailFallback.summary}
              onOpen={() =>
                tailFallback.userMessageId != null
                  ? void openTurnDiff(conversationId, tailFallback.userMessageId, null)
                  : // 归属未知（本轮用户消息不在当前页 / 还是本地临时 id）：手里已有带正文的
                    // 当前轮汇总，直接交给右栏，不再按 id 去取。
                    openDiff(tailFallback.summary, tailFallback.turnKey)
              }
              active={
                tailFallback.turnKey !== null &&
                previewOpen &&
                previewView === 'diff' &&
                diffTurnKey === tailFallback.turnKey
              }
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
