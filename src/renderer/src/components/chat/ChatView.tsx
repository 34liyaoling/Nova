import { type FC, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw, History } from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useRun } from '@/stores/chatStore'
import { Spinner } from '@/components/ui'
import { parseToolCalls, FILE_PATH_TOOLS } from '@/utils/toolCalls'
import { MessageList } from './MessageList'
import { ChatInput } from './ChatInput'
import { EmptyState } from './EmptyState'
import { CheckpointList } from '@/components/workspace/CheckpointList'

/**
 * 版式方案 —— 用户在对比两版，**切换只改这一个常量**（改完 HMR 立即生效）：
 *
 *   1 = 正文列与输入框一起放宽：三者（助手内容 / 用户气泡 / 输入框）左右仍严格对齐。
 *   2 = 输入框原地不动；助手内容只向左扩（右边界仍与输入框对齐）、
 *       用户气泡只向右扩（左边界不动）。两侧各外扩 (放宽量)/2，故整体框仍然居中。
 *
 * 两版共用的放宽量：列外留白一旦超过 EXTRA_BLANK_CAP，多出来的就让正文列吃掉，
 * 直到 WIDE_MAX 封顶 —— 用连续值而非「是否全屏」开关，避免跨阈值时跳变。
 *
 * 读它时用 `as number`：常量是字面量类型，若在调用处直接写 `LAYOUT_VARIANT === 1`，
 * TS 会以「类型 2 与 1 无重叠」报 TS2367 —— 与切哪个方案无关，纯类型收窄所致。
 */
export const LAYOUT_VARIANT: 1 | 2 = 2

/** 方案 1 时输入框跟随正文列一起放宽；方案 2 输入框原地不动。 */
const WIDE_INPUT = (LAYOUT_VARIANT as number) === 1

/** 窄窗口保持的正文列宽（与 Tailwind max-w-3xl 一致）。 */
const BASE_MAX_PX = 768
/** 宽屏下的正文列上限。 */
const WIDE_MAX_PX = 1080
/** 列外留白上限：超过就让正文列吃掉（288 = 2 × 144）。 */
const EXTRA_BLANK_CAP_PX = 144
/**
 * 方案 2 里用户气泡向右扩时与右侧星标轨的最小间距。
 * 星标轨左缘距正文可用区右缘约 16px，故留 30px 即不会压到星。
 */
const RAIL_CLEARANCE_PX = 30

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
  // 当前会话的运行态：用来区分「空会话」与「空会话但第一轮正在跑」。
  const run = useRun(conversationId)
  const isLive = run.status !== 'idle'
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

  // ── 版式：把放宽量算成三个 CSS 变量，供 MessageList / ChatInput 消费 ──────────
  // 量的是本组件根节点（它同时包住正文区与输入框，宽度即画布可用宽）。
  // 用变量而不是直接传数字：正文列与输入框在两个组件里，变量能保证两者取到同一个值。
  //   --nova-content-max  放宽后的正文列上限（方案 1 的列与输入框共用）
  //   --nova-ext          方案 2 的单侧外扩量 = (放宽量)/2，助手向左、用户向右
  const rootRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = (): void => {
      const avail = el.clientWidth
      // 正文列实际可用宽：外层 px-6 占掉两侧各 24px。
      const base = Math.min(BASE_MAX_PX, Math.max(0, avail - 48))
      // 列外留白超过上限就把多出来的让给正文列，直到 WIDE_MAX 封顶。
      const wide = Math.min(
        WIDE_MAX_PX,
        Math.max(BASE_MAX_PX, avail - EXTRA_BLANK_CAP_PX * 2)
      )
      const gutter = Math.max(0, (avail - base) / 2)
      // 两侧各外扩一半，整体框仍居中；右侧再夹一道「别撞上星标轨」。
      const ext = Math.min(
        Math.max(0, (wide - base) / 2),
        Math.max(0, gutter - RAIL_CLEARANCE_PX)
      )
      el.style.setProperty('--nova-content-max', `${wide}px`)
      el.style.setProperty('--nova-ext', `${ext}px`)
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
        <MessageList conversationId={conversationId} variant={LAYOUT_VARIANT} />
      </div>
      <ChatInput
        conversationId={conversationId}
        wide={WIDE_INPUT}
      />
    </div>
  )
}

export default ChatView
