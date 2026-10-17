import { useEffect, useMemo, useRef, useState, type FC, type ReactNode } from 'react'
import { AlertTriangle, Check, ChevronRight, Copy, Cpu, Forward, RotateCcw, Sparkles, ThumbsDown, ThumbsUp, Undo2 } from 'lucide-react'
import { IconToolGeneric } from '@/components/icons/NovaIcons'
import { Collapse, showToast } from '@/components/ui'
import { cn } from '@/utils/cn'
import type { Message } from '@shared/types'
import { useChatStore } from '@/stores/chatStore'
import { useConversationStore } from '@/stores/conversationStore'
import { findRollbackTargetByMessage, type RollbackTarget } from '@/utils/rollback'
import { RollbackConfirmDialog } from '@/components/workspace/RollbackConfirmDialog'
import { StepTimeline, buildRunSteps } from './StepTimeline'
import { formatDuration, getRunDuration } from '@/utils/runDuration'

export interface MessageBubbleProps {
  message: Message
  /** 用户消息定位命中：给气泡描一圈主色（见 MessageList 的星标轨）。 */
  highlighted?: boolean
  /** 所属会话：用户消息悬浮操作条据此取检查点、发起回退。 */
  conversationId?: number
}

const formatTime = (iso: string): string => {
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

/** 回答末尾操作条上的单个图标按钮（赞/踩有选中态）。 */
const RunAction: FC<{
  label: string
  onClick: () => void
  active?: boolean
  disabled?: boolean
  children: ReactNode
}> = ({ label, onClick, active, disabled, children }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label={label}
    title={label}
    aria-pressed={active}
    className={cn(
      'flex h-7 w-7 items-center justify-center rounded-md transition-colors duration-fast ease-standard',
      disabled
        ? 'cursor-not-allowed text-muted-foreground/40'
        : active
          ? 'bg-accent/15 text-primary'
          : 'text-muted-foreground hover:bg-accent/10 hover:text-foreground'
    )}
  >
    {children}
  </button>
)

/** 悬浮操作条上的单个图标按钮。 */
const ActionButton: FC<{
  label: string
  onClick: () => void
  disabled?: boolean
  children: ReactNode
}> = ({ label, onClick, disabled, children }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label={label}
    title={label}
    className={cn(
      'flex h-7 w-7 items-center justify-center rounded-md transition-colors duration-fast ease-standard',
      disabled
        ? 'cursor-not-allowed text-muted-foreground/40'
        : 'text-muted-foreground hover:bg-accent/10 hover:text-foreground'
    )}
  >
    {children}
  </button>
)

const UserMessage: FC<{
  message: Message
  highlighted?: boolean
  conversationId?: number
}> = ({ message, highlighted, conversationId }) => {
  const checkpoints = useConversationStore((s) => s.checkpoints)
  const isStreaming = useChatStore((s) =>
    conversationId ? Boolean(s.runs[conversationId]?.isStreaming) : false
  )
  const [copied, setCopied] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState<RollbackTarget | null>(null)

  // 回退点只能是用户轮：按这条消息的 id 反查它的 user_message 档。
  // 历史会话可能没有检查点，此时按钮置灰而不是点了才报错。
  const target = useMemo(
    () =>
      conversationId
        ? findRollbackTargetByMessage(conversationId, checkpoints, message.id)
        : null,
    [conversationId, checkpoints, message.id]
  )

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(message.content ?? '')
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      showToast('error', '复制失败，请手动选择文本')
    }
  }

  const handleRollback = () => {
    if (isStreaming) {
      showToast('error', '请先停止当前任务，再进行回退')
      return
    }
    if (!target) {
      showToast('error', '该轮没有可回退的记录（历史会话可能未生成检查点）')
      return
    }
    setConfirmTarget(target)
  }

  return (
    <>
      {/* data-user-key 是右侧星标轨的滚动锚点：点击某颗星时按它反查这条消息。
          group 让悬浮操作条只在鼠标进入本条消息时浮现（避免整屏都是图标）。 */}
      <div
        data-user-key={message.id}
        className="group flex flex-col items-end gap-1 fade-in"
      >
        {/* 随消息发送的图片。src 是后端内联的 data URL —— 渲染层 CSP 必须放行 img-src data:，
            否则会被拦成空白（这条曾踩过）。限高避免大图把整屏撑满。 */}
        {message.images && message.images.length > 0 && (
          <div className="flex max-w-[80%] flex-wrap justify-end gap-2">
            {message.images.map((img, i) => (
              <img
                key={`${message.id}-img-${i}`}
                src={img.dataUrl}
                alt={`附图 ${i + 1}`}
                title={img.width && img.height ? `${img.width}×${img.height}` : undefined}
                className="max-h-64 rounded-xl border border-border object-contain"
              />
            ))}
          </div>
        )}
        {/* 只发图不写字时正文为空，就不再渲染一个空气泡 */}
        {message.content ? (
          <div
            className={cn(
              'max-w-[80%] whitespace-pre-wrap break-words',
              'rounded-2xl rounded-br-md bg-secondary px-3.5 py-2.5 text-sm text-secondary-foreground',
              highlighted && 'ring-2 ring-primary/45'
            )}
          >
            {message.content}
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {formatTime(message.createTime)}
          </span>
          <div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-fast ease-standard group-hover:opacity-100 focus-within:opacity-100">
            <ActionButton label="复制提问" onClick={() => void handleCopy()}>
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </ActionButton>
            {/* 重新生成是回答级能力，放在回答末尾（见 AgentRunBubble），这里只留提问级的两项 */}
            <ActionButton
              label="回退到本轮对话发起前"
              onClick={handleRollback}
              disabled={!target}
            >
              <Undo2 className="h-3.5 w-3.5" />
            </ActionButton>
          </div>
        </div>
      </div>

      <RollbackConfirmDialog
        target={confirmTarget}
        onClose={() => setConfirmTarget(null)}
      />
    </>
  )
}

/**
 * Renders ONE agent run — the consecutive assistant + tool messages that
 * belong to a single user query — as a single continuous timeline. All of the
 * run's thinking / tool-execution / text steps share one vertical rail instead
 * of each assistant message drawing its own separate timeline.
 */
export interface AgentRunBubbleProps {
  /** The assistant + tool messages of one agent run, in chronological order. */
  messages: Message[]
  /** 回合稳定键（该回合首条消息 id），右栏检视器据此反查步骤。 */
  runKey?: string
  /** When every step is part of a live agent turn. */
  isStreaming?: boolean
  /** 所属会话：赞/踩要提交到后端，复制/重新生成/转发也按回合归属。 */
  conversationId?: number
}

export const AgentRunBubble: FC<AgentRunBubbleProps> = ({
  messages,
  runKey,
  isStreaming,
  conversationId,
}) => {
  const steps = useMemo(() => buildRunSteps(messages), [messages])
  const [expanded, setExpanded] = useState(false)
  const first = messages[0]
  const interrupted = messages.some((m) => m.status === 'interrupted')

  // 右栏检视器：只认属于本回合的选中项，其余回合的选中与我无关。
  const inspectedStep = useChatStore((s) => s.inspectedStep)
  const inspectStep = useChatStore((s) => s.inspectStep)
  const selectedIndex =
    inspectedStep && runKey != null && inspectedStep.runKey === runKey
      ? inspectedStep.index
      : null

  // ── 右栏产物卡片 → 正文定位 ─────────────────────────────────────────────
  // 本回合的定位目标（同样只认属于本回合的请求）。命中时：先确保过程步骤展开
  // （折叠时锚点根本不渲染），再把该步滚到视野中间并短暂高亮。
  const stepFocus = useChatStore((s) => s.stepFocus)
  const focusIndex =
    stepFocus && runKey != null && stepFocus.runKey === runKey
      ? stepFocus.index
      : null
  const runRef = useRef<HTMLDivElement | null>(null)
  const [highlightIndex, setHighlightIndex] = useState<number | null>(null)

  // 完成态折叠：过程步骤（思考 / 工具 / 子代理）收起，只留最终正文；流式期间始终展开全过程。
  const processSteps = useMemo(() => steps.filter((s) => s.kind !== 'text'), [steps])
  const collapsible = processSteps.length > 0
  const collapsed = !isStreaming && collapsible && !expanded

  useEffect(() => {
    if (focusIndex == null || !stepFocus) return
    // 折叠时目标步骤不在 DOM 里：先展开，本次到此为止 —— collapsed 变化会让本效应
    // 再跑一遍，那时锚点已渲染出来，才真正滚动。
    if (collapsed) {
      setExpanded(true)
      return
    }
    const el = runRef.current?.querySelector<HTMLElement>(
      `[data-step-key="${stepFocus.runKey}:${focusIndex}"]`
    )
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setHighlightIndex(focusIndex)
    // stepFocus 进依赖（而非只看 focusIndex）：连点同一张卡片要能重放定位与高亮。
  }, [stepFocus, focusIndex, collapsed])

  // 高亮自动退场。依赖 stepFocus 而非 highlightIndex：重复定位同一步时后者不变，
  // 挂在这里才能把上一轮的定时器清掉、重新计时（否则第二次高亮会提前消失）。
  useEffect(() => {
    if (highlightIndex == null) return
    const id = window.setTimeout(() => setHighlightIndex(null), 1600)
    return () => window.clearTimeout(id)
  }, [highlightIndex, stepFocus])

  // 折叠后时间线只渲染正文，但序号必须保留全量序号 —— 否则右栏会检视到另一步。
  const visible = useMemo(() => {
    const pairs = steps.map((step, index) => ({ step, index }))
    return collapsed ? pairs.filter((p) => p.step.kind === 'text') : pairs
  }, [steps, collapsed])

  // 本轮耗时：按该轮最后一条 assistant 消息 id 回查本地记录
  const durationMs = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.role === 'assistant' && message.content) {
        return getRunDuration(message.id)
      }
    }
    return null
  }, [messages])

  // 折叠行摘要：思考 N 段 · M 个工具 · K 个子代理
  const processSummary = useMemo(() => {
    const parts: string[] = []
    const thinking = processSteps.filter((s) => s.kind === 'thinking').length
    const tools = processSteps.filter((s) => s.kind === 'tool').length
    const agents = processSteps.filter((s) => s.kind === 'agent').length
    if (thinking) parts.push(`思考 ${thinking} 段`)
    if (tools) parts.push(`${tools} 个工具`)
    if (agents) parts.push(`${agents} 个子代理`)
    return parts.join(' · ')
  }, [processSteps])

  // ── 回答末尾操作条（复制 / 重新生成 / 转发 / 赞 / 踩 / 消耗）───────────
  // 评价挂在「最后一条有正文的助手消息」上：一回合可能分多段正文，但用户评的是
  // 这段回答整体，落在收尾那条最好定位，也方便后端按 message_id 去重。
  const feedbackMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'assistant' && m.content?.trim()) return m.id
    }
    return null
  }, [messages])

  const rating = useConversationStore((s) =>
    feedbackMessageId === null ? undefined : s.feedbacks[feedbackMessageId]
  )
  const setFeedback = useConversationStore((s) => s.setFeedback)

  const answerText = useMemo(
    () =>
      messages
        .filter((m) => m.role === 'assistant' && m.content?.trim())
        .map((m) => m.content.trim())
        .join('\n\n'),
    [messages]
  )
  const [answerCopied, setAnswerCopied] = useState(false)

  const copyAnswer = async () => {
    try {
      await navigator.clipboard.writeText(answerText)
      setAnswerCopied(true)
      window.setTimeout(() => setAnswerCopied(false), 1500)
    } catch {
      showToast('error', '复制失败，请手动选择文本')
    }
  }

  const toggleFeedback = async (next: 'up' | 'down') => {
    if (!conversationId || feedbackMessageId === null) return
    // 再点同一个 = 取消评价
    const target = rating === next ? null : next
    try {
      await setFeedback(conversationId, feedbackMessageId, target)
    } catch {
      showToast('error', '反馈提交失败，请重试')
    }
  }

  // A run that ended up with no renderable body.
  if (steps.length === 0) {
    if (!interrupted || !first) return null
    return (
      <div className="flex flex-col gap-1.5 fade-in">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center">
            <Cpu className="h-4 w-4 text-foreground" />
          </span>
          <span className="text-sm font-semibold text-foreground">Nova</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {formatTime(first.createTime)}
          </span>
          <span className="flex items-center gap-1 text-xs text-yellow-600 dark:text-yellow-500">
            <AlertTriangle className="h-3 w-3" />
            已中断
          </span>
        </div>
      </div>
    )
  }

  return (
    <div ref={runRef} className="flex flex-col gap-1.5 fade-in">
      {/* 回合头两行：第一行是头像图标 + 名称，第二行是耗时 / 过程摘要；正文紧随其后。
          三者共用同一条左边界 —— 不再留头像槽位把正文整体右推，扫读时左边线是齐的。
          槽位固定 24px：换图标不改变「Nova」与正文的横向位置。 */}
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center">
          <Cpu className="h-4 w-4 text-foreground" />
        </span>
        <span className="text-sm font-semibold text-foreground">Nova</span>
      </div>
      {!isStreaming && (durationMs != null || collapsible) ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {collapsible ? (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              title={expanded ? '收起执行过程' : '展开执行过程'}
              className="flex items-center gap-1.5 transition-colors duration-fast ease-standard hover:text-foreground"
            >
              <ChevronRight
                className={cn(
                  'h-3.5 w-3.5 shrink-0 transition-transform duration-fast ease-standard',
                  expanded && 'rotate-90'
                )}
              />
              <span className="font-mono">
                {durationMs != null ? `用时 ${formatDuration(durationMs)}` : '已完成'}
              </span>
              {processSummary ? (
                <span className="text-muted-foreground/70">· {processSummary}</span>
              ) : null}
            </button>
          ) : (
            <span className="font-mono">
              用时 {durationMs != null ? formatDuration(durationMs) : '—'}
            </span>
          )}
        </div>
      ) : null}
      <div key={collapsed ? 'collapsed' : 'expanded'} className="motion-pop-in">
        <StepTimeline
          steps={visible.map((p) => p.step)}
          stepIndices={visible.map((p) => p.index)}
          runKey={runKey}
          selectedIndex={selectedIndex}
          highlightedIndex={highlightIndex}
          onInspectStep={inspectStep}
          isStreaming={isStreaming}
        />
      </div>
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground">
          {first ? formatTime(first.createTime) : ''}
        </span>
        {interrupted && (
          <span className="flex items-center gap-1 text-xs text-yellow-600 dark:text-yellow-500">
            <AlertTriangle className="h-3 w-3" />
            已中断
          </span>
        )}
      </div>
      {!isStreaming && (
        <div className="mt-0.5 flex items-center gap-1">
          <RunAction label="复制回答" onClick={() => void copyAnswer()}>
            {answerCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          </RunAction>
          {/* 重新生成与转发是回答级能力，本期只放图标占位，不触发任何请求 */}
          <RunAction
            label="重新生成"
            onClick={() => showToast('info', '重新生成功能即将上线，当前为占位入口')}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </RunAction>
          <RunAction
            label="转发"
            onClick={() => showToast('info', '转发功能即将上线，当前为占位入口')}
          >
            <Forward className="h-3.5 w-3.5" />
          </RunAction>
          <RunAction
            label="赞"
            active={rating === 'up'}
            disabled={feedbackMessageId === null}
            onClick={() => void toggleFeedback('up')}
          >
            <ThumbsUp className="h-3.5 w-3.5" />
          </RunAction>
          <RunAction
            label="踩"
            active={rating === 'down'}
            disabled={feedbackMessageId === null}
            onClick={() => void toggleFeedback('down')}
          >
            <ThumbsDown className="h-3.5 w-3.5" />
          </RunAction>
          <span className="mx-1 h-3 w-px bg-border" />
          {/* 消耗先占位：计费口径（额度/积分）未定，这里不编造数字 */}
          <span
            className="flex items-center gap-1 text-xs text-muted-foreground"
            title="计费标准制定中，暂不展示数值"
          >
            消耗
            <Sparkles className="h-3 w-3" />
            —
          </span>
          <span className="ml-auto text-xs text-muted-foreground/70">由 AI 生成</span>
        </div>
      )}
    </div>
  )
}

const ToolMessage: FC<{ message: Message }> = ({ message }) => {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="flex items-start gap-2.5 fade-in">
      <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full">
        <IconToolGeneric className="h-3.5 w-3.5 text-foreground" />
      </div>
      <div className="min-w-0 flex-1 rounded-lg border border-accent/40 bg-accent/20 shadow-elevation-1">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors duration-fast ease-standard hover:bg-accent/10"
        >
          <span className="text-xs font-semibold text-accent-foreground">
            工具执行结果
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {!expanded && message.content}
          </span>
          <ChevronRight
            className={cn(
              'ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-fast ease-standard',
              expanded ? 'rotate-90' : 'rotate-0'
            )}
          />
        </button>
        <Collapse open={expanded}>
          <pre className="mx-3 mb-3 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-sunken px-3 py-2 font-mono text-xs leading-relaxed text-muted-foreground">
            {message.content}
          </pre>
        </Collapse>
      </div>
      <span className="pt-0.5 text-xs text-muted-foreground">
        {formatTime(message.createTime)}
      </span>
    </div>
  )
}

export const MessageBubble: FC<MessageBubbleProps> = ({
  message,
  highlighted,
  conversationId,
}) => {
  if (message.role === 'system') {
    return null
  }

  if (message.role === 'user') {
    return (
      <UserMessage
        message={message}
        highlighted={highlighted}
        conversationId={conversationId}
      />
    )
  }

  if (message.role === 'tool') {
    return <ToolMessage message={message} />
  }

  // Assistant messages are normally aggregated per agent run in MessageList;
  // this fallback keeps a lone assistant message rendering correctly.
  return <AgentRunBubble messages={[message]} conversationId={conversationId} />
}

export default MessageBubble