import { useMemo, useState, type FC } from 'react'
import {
  User,
  Cpu,
  Wrench,
  AlertTriangle,
  ChevronRight,
} from 'lucide-react'
import { cn } from '@/utils/cn'
import type { Message } from '@shared/types'
import { StepTimeline, buildRunSteps } from './StepTimeline'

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

const UserMessage: FC<{ message: Message }> = ({ message }) => (
  <div className="flex flex-col items-end gap-1 fade-in">
    <div className="flex items-start gap-2.5">
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
        <User className="h-3.5 w-3.5" />
      </div>
      <div
        className={cn(
          'max-w-[80%] whitespace-pre-wrap break-words',
          'rounded-2xl rounded-br-md bg-secondary px-3.5 py-2.5 text-sm text-secondary-foreground'
        )}
      >
        {message.content}
      </div>
    </div>
    <span className="pr-10 text-xs text-muted-foreground">
      {formatTime(message.createTime)}
    </span>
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
  /** When every step is part of a live agent turn. */
  isStreaming?: boolean
}

export const AgentRunBubble: FC<AgentRunBubbleProps> = ({
  messages,
  isStreaming,
}) => {
  const steps = useMemo(() => buildRunSteps(messages), [messages])
  const first = messages[0]
  const interrupted = messages.some((m) => m.status === 'interrupted')

  // A run that ended up with no renderable body.
  if (steps.length === 0) {
    if (!interrupted || !first) return null
    return (
      <div className="flex flex-col gap-1 fade-in">
        <div className="flex items-start gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent-foreground">
            <Cpu className="h-3.5 w-3.5" />
          </div>
          <div className="flex items-center gap-2 pt-2">
            <span className="text-xs text-muted-foreground">
              {formatTime(first.createTime)}
            </span>
            <span className="flex items-center gap-1 text-xs text-yellow-600 dark:text-yellow-500">
              <AlertTriangle className="h-3 w-3" />
              已中断
            </span>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1 fade-in">
      <div className="flex items-start gap-2.5">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent-foreground">
          <Cpu className="h-3.5 w-3.5" />
        </div>
        <div className="min-w-0 flex-1 pt-0.5">
          <StepTimeline steps={steps} isStreaming={isStreaming} />
        </div>
      </div>
      <div className="flex items-center gap-2 pl-9">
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
    </div>
  )
}

const ToolMessage: FC<{ message: Message }> = ({ message }) => {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="flex items-start gap-2.5 fade-in">
      <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent-foreground">
        <Wrench className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 flex-1 rounded-lg border border-accent/40 bg-accent/20">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent/10"
        >
          <span className="text-xs font-semibold text-accent-foreground">
            工具执行结果
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {!expanded && message.content}
          </span>
          <ChevronRight
            className={cn(
              'ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform',
              expanded ? 'rotate-90' : 'rotate-0'
            )}
          />
        </button>
        {expanded ? (
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words px-3 pb-3 font-mono text-xs leading-relaxed text-muted-foreground">
            {message.content}
          </pre>
        ) : null}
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