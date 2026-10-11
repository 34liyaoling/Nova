import { useMemo, useState, type FC } from 'react'
import { AlertTriangle, ChevronRight } from 'lucide-react'
import { Collapse } from '@/components/ui'
import { cn } from '@/utils/cn'
import type { Message } from '@shared/types'
import { useChatStore } from '@/stores/chatStore'
import { StepTimeline, buildRunSteps } from './StepTimeline'
import { formatDuration, getRunDuration } from '@/utils/runDuration'

export interface MessageBubbleProps {
  message: Message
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

/** kicker 分隔点：等宽小字里的分隔一律用它，避免各处的 · 字号不一致。 */
const Dot: FC = () => <span className="text-muted-foreground/40">·</span>

/**
 * 用户消息 —— 左对齐「提问」块。
 *
 * 原先与主流聊天产品一样是右对齐灰气泡（rounded-2xl rounded-br-md bg-secondary）。
 * 这里改成一条带左侧主色竖线的块 + 一行等宽 kicker（提问 · 14:32），与助手的
 * 「回答」回合共用同一条左轴 —— 这是整页最强的一处「去 chatbot 感」。
 */
const UserMessage: FC<{ message: Message }> = ({ message }) => (
  <div className="fade-in">
    <div className="flex items-center gap-2">
      <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
        提问
      </span>
      <span className="font-mono text-[10px] tabular-nums text-muted-foreground/60">
        {formatTime(message.createTime)}
      </span>
    </div>
    <div className="mt-2 whitespace-pre-wrap break-words rounded-r-lg border-l-2 border-primary bg-surface-sunken px-3.5 py-2.5 text-sm leading-relaxed text-foreground">
      {message.content}
    </div>
  </div>
)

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
}

export const AgentRunBubble: FC<AgentRunBubbleProps> = ({
  messages,
  runKey,
  isStreaming,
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

  // 完成态折叠：过程步骤（思考 / 工具 / 子代理）收起，只留最终正文；流式期间始终展开全过程。
  const processSteps = useMemo(() => steps.filter((s) => s.kind !== 'text'), [steps])
  const collapsible = processSteps.length > 0
  const collapsed = !isStreaming && collapsible && !expanded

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

  // A run that ended up with no renderable body.
  if (steps.length === 0) {
    if (!interrupted || !first) return null
    return (
      <div className="flex items-center gap-1.5 fade-in">
        <span className="font-mono text-[11px] text-muted-foreground">回答</span>
        <Dot />
        <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
          {formatTime(first.createTime)}
        </span>
        <span className="flex items-center gap-1 text-xs text-yellow-600 dark:text-yellow-500">
          <AlertTriangle className="h-3 w-3" />
          已中断
        </span>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1 fade-in">
      {/* 回合头：一行等宽 kicker（取代原圆形 Cpu 头像）。头像在同类产品里用来标
          「这是助手」，但每回合一个圆点串起来正是最像 chatbot 的地方；换成编辑式
          的等宽 kicker 后与空态页的报头同族。 */}
      {!isStreaming && (durationMs != null || collapsible) ? (
        <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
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
              <span>回答</span>
              {durationMs != null ? (
                <>
                  <Dot />
                  <span>用时 {formatDuration(durationMs)}</span>
                </>
              ) : null}
              {processSummary ? (
                <>
                  <Dot />
                  <span className="text-muted-foreground/70">{processSummary}</span>
                </>
              ) : null}
            </button>
          ) : (
            <span className="flex items-center gap-1.5">
              <span>回答</span>
              {durationMs != null ? (
                <>
                  <Dot />
                  <span>用时 {formatDuration(durationMs)}</span>
                </>
              ) : null}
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
          onInspectStep={inspectStep}
          isStreaming={isStreaming}
        />
      </div>
      <div className="flex items-center gap-2">
        <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
          {first ? formatTime(first.createTime) : ''}
        </span>
        {interrupted && (
          <span className="flex items-center gap-1 text-xs text-yellow-600 dark:text-yellow-500">
            <AlertTriangle className="h-3 w-3" />
            已中断
          </span>
        )}
      </div>
    </div>
  )
}

const ToolMessage: FC<{ message: Message }> = ({ message }) => {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="flex items-start gap-2.5 fade-in">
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

export const MessageBubble: FC<MessageBubbleProps> = ({ message }) => {
  if (message.role === 'system') {
    return null
  }

  if (message.role === 'user') {
    return <UserMessage message={message} />
  }

  if (message.role === 'tool') {
    return <ToolMessage message={message} />
  }

  // Assistant messages are normally aggregated per agent run in MessageList;
  // this fallback keeps a lone assistant message rendering correctly.
  return <AgentRunBubble messages={[message]} />
}

export default MessageBubble