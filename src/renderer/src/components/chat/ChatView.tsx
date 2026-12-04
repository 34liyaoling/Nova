import { type FC, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw, History, ListChecks } from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useRunSelector } from '@/stores/chatStore'
import { usePreviewStore } from '@/stores/previewStore'
import { Spinner } from '@/components/ui'
import { parseToolCalls, FILE_PATH_TOOLS } from '@/utils/toolCalls'
import { MessageList } from './MessageList'
import { ChatInput } from './ChatInput'
import { SandboxConfirmDialog } from '@/components/sandbox/SandboxConfirmDialog'
import { ApprovalCard } from '@/components/tools/ApprovalCard'
import { AskUserCard } from '@/components/tools/AskUserCard'
import { EmptyState } from './EmptyState'
import { TurnHistoryPanel } from '@/components/workspace/TurnHistoryPanel'

/**
 * 版式：宽屏下正文列与输入框**一起**放宽，两者始终左右严格对齐。
 *
 * 放宽量：列外留白一旦超过 EXTRA_BLANK_CAP，多出来的就让正文列吃掉，直到 WIDE_MAX
 * 封顶 —— 用连续值而非「是否全屏」开关，避免跨阈值时跳变（拖右侧栏会一次差 300px）。
 * 窄窗口下完全不触发，仍是 768px。
 */
/** 窄窗口保持的正文列宽（与 Tailwind max-w-3xl 一致）。 */
const BASE_MAX_PX = 768
/** 宽屏下的正文列上限。 */
const WIDE_MAX_PX = 1080
/** 列外留白上限：超过就让正文列吃掉（288 = 2 × 144）。 */
const EXTRA_BLANK_CAP_PX = 144

export const ChatView: FC = () => {
  const currentConversation = useConversationStore((s) => s.currentConversation)
  const isLoadingDetail = useConversationStore((s) => s.isLoadingDetail)
  const detailError = useConversationStore((s) => s.detailError)
  const retryLoadDetail = useConversationStore((s) => s.retryLoadDetail)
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
  // 当前会话的运行态：用来区分「空会话」与「空会话但第一轮正在跑」。
  // 逐字段订阅：整个 run 每个流式分片都会换引用，而这里只关心四个互不相关的字段。
  const runStatus = useRunSelector(conversationId, (run) => run.status)
  const pendingAsk = useRunSelector(conversationId, (run) => run.pendingAsk)
  const pendingApproval = useRunSelector(conversationId, (run) => run.pendingApproval)
  // plan 是数组引用：只在计划真正变更时才变，取它不会跟着 token 重渲染。
  const plan = useRunSelector(conversationId, (run) => run.plan)
  const isLive = runStatus !== 'idle'
  // 有卡片时铺遮罩、拦住输入框：用户必须先处理卡片，不能绕过它继续发消息。
  const overlayOpen = pendingAsk !== null || pendingApproval !== null
  const openPlan = usePreviewStore((s) => s.openPlan)
  // 计划入口只用三个数：总数、完成数、正在进行的那一句「正在…」。
  const planCount = plan?.length ?? 0
  const planDone = plan?.filter((s) => s.status === 'completed').length ?? 0
  const planRunning = plan?.find((s) => s.status === 'in_progress')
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

  // ── 版式：把放宽后的宽度算成一个 CSS 变量，供 MessageList / ChatInput 消费 ──────
  // 量的是本组件根节点（它同时包住正文区与输入框，宽度即画布可用宽）。
  // 用变量而不是直接传数字：正文列与输入框在两个组件里，变量能保证两者取到同一个值，
  // 否则「一起放宽」就变成两边各算各的、对不齐。
  //   --nova-content-max  放宽后的正文列上限（正文列与输入框共用）
  const rootRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = (): void => {
      const avail = el.clientWidth
      // 列外留白超过上限就把多出来的让给正文列，直到 WIDE_MAX 封顶。
      const wide = Math.min(
        WIDE_MAX_PX,
        Math.max(BASE_MAX_PX, avail - EXTRA_BLANK_CAP_PX * 2)
      )
      el.style.setProperty('--nova-content-max', `${wide}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // ── Loading state ────────────────────────────────────────────────────
  if (isLoadingDetail) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <Spinner size="lg" />
        <span className="text-sm text-muted-foreground">加载对话…</span>
      </div>
    )
  }

  // ── 详情加载失败态（断网 / 超时 / 服务错误）────────────────────────────
  // 与「空会话」严格区分：不渲染输入框空态，给消息 + 重试，避免用户以为对话丢了。
  if (detailError && !hasConversation) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <RefreshCw className="h-7 w-7 text-muted-foreground/60" />
        <p className="max-w-xs text-sm text-muted-foreground">{detailError}</p>
        <button
          type="button"
          onClick={() => void retryLoadDetail()}
          className="rounded-lg border border-border bg-card px-3.5 py-1.5 text-sm text-foreground shadow-elevation-1 transition-colors hover:bg-accent/60"
        >
          重试
        </button>
      </div>
    )
  }

  // ── 空态画布 ──────────────────────────────────────────────────────────
  // 「没有任何会话」与「会话已建立但还没有消息」共用一个空态版面（用户要求）。
  // 输入框不再停靠在画布底部，而是由 EmptyState 的 input 插槽注入、随整组居中。
  // 判定要与 MessageList 一致的边界：还在跑第一轮（isLive）时不算空态 —— 那时
  // 上面已经有乐观气泡在显示，画布要让位给对话流。
  const messageCount = messages?.length ?? 0
  if (!hasConversation || (messageCount === 0 && !isLive)) {
    return (
      <div ref={rootRef} className="flex h-full flex-col">
        <EmptyState
          animate={!hasConversation}
          input={<ChatInput conversationId={conversationId} />}
        />
      </div>
    )
  }

  // ── Active conversation ──────────────────────────────────────────────
  return (
    <div ref={rootRef} className="flex h-full flex-col">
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
        {/* 计划入口：常驻一行，点开切到右栏「计划」页签。
            必须有这个入口——右栏可能正停在产物或变更页，只靠页签徽标用户看不到进度。 */}
        {planCount > 0 ? (
          <button
            type="button"
            onClick={openPlan}
            aria-label={`查看任务计划，已完成 ${planDone} / ${planCount} 步`}
            title={planRunning ? planRunning.activeForm ?? planRunning.title : '查看任务计划'}
            className="flex h-7 max-w-[18rem] shrink-0 items-center gap-1.5 rounded-md px-2 font-mono text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
          >
            <ListChecks className="h-3.5 w-3.5 shrink-0" />
            <span className="shrink-0">
              {planDone}/{planCount}
            </span>
            {planRunning ? (
              <span className="hidden min-w-0 truncate font-sans text-[11px] lg:inline">
                {planRunning.activeForm ?? planRunning.title}
              </span>
            ) : null}
          </button>
        ) : null}
        <button
          type="button"
          aria-label="历史与回退"
          title="历史 / 回退到某一轮之前"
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
        <TurnHistoryPanel
          conversationId={conversationId}
          open={checkpointOpen}
          onOpenChange={setCheckpointOpen}
        />
      )}

      <div className="min-h-0 flex-1">
        <MessageList conversationId={conversationId} />
      </div>
      {/*
        浮层**覆盖在输入框上**，不是贴在它上沿之上：
        - 提问/审批期间用户必须先处理卡片，不能让他在输入框里绕过它继续发消息
          （回合正挂着等结果，此时再发一条只会让状态错乱）；
        - 卡片从底部升起（motion-rise-in），高于输入框时自然向上盖住消息区底部；
        - 卡片存在时铺一层半透明遮罩，明确「这里暂时不可用」，同时拦住点击。
        顺序：越界确认 → 提问 → 工具授权（先解决路径边界，再问要什么，最后谈准不准动手）。
      */}
      <div className="relative shrink-0">
        {overlayOpen ? (
          <div
            aria-hidden
            className="absolute inset-0 z-30 bg-background/60 backdrop-blur-[1px]"
          />
        ) : null}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-40 flex items-end px-6 pb-2">
          <div className="motion-rise-in pointer-events-auto mx-auto max-h-[min(70vh,520px)] w-full max-w-[var(--nova-content-max,860px)] space-y-2 overflow-y-auto overscroll-contain">
            <SandboxConfirmDialog />
            <AskUserCard conversationId={conversationId} />
            <ApprovalCard conversationId={conversationId} />
          </div>
        </div>
        <ChatInput conversationId={conversationId} />
      </div>
    </div>
  )
}

export default ChatView
