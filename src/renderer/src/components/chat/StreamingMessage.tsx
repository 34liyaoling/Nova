import { useEffect, useMemo, type FC } from 'react'
import { AlertTriangle, Cpu } from 'lucide-react'
import { useChatStore, type StreamingStatus, type ToolExecOutcome, type StreamStep } from '@/stores/chatStore'
import { useConversationStore } from '@/stores/conversationStore'
import { showToast } from '@/components/ui'
import { StepTimeline, type TimelineStepData } from './StepTimeline'

export interface StreamingMessageProps {
  /** Conversation id, used for context (approval handled in ChatView). */
  conversationId: number
}

const formatTime = (iso: string): string => {
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

/** Mapping of streaming status to a small visual indicator. */
const statusConfig: Record<StreamingStatus, { label: string; text: string }> = {
  idle: { label: '等待中', text: 'text-muted-foreground' },
  streaming: { label: '生成中…', text: 'text-muted-foreground' },
  awaiting_tool: { label: '调用工具中…', text: 'text-accent-foreground' },
  awaiting_approval: {
    label: '等待确认',
    text: 'text-yellow-600 dark:text-yellow-500',
  },
  error: { label: '出错了', text: 'text-red-500' },
  done: { label: '已完成', text: 'text-green-500' },
}

/**
 * Build the ordered step list from live streaming state, mirroring the
 * structure produced by `buildRunSteps` for persisted runs so the in-flight
 * and historical views render identically. `steps` preserves narrative order
 * (思考 → 工具 → 思考 → 工具 → …), so each tool call sits directly under the
 * reasoning that preceded it rather than under one big merged thinking block.
 */
function buildStreamingSteps(
  steps: StreamStep[],
  toolResults: Record<string, ToolExecOutcome>
): TimelineStepData[] {
  const out: TimelineStepData[] = []

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    if (s.kind === 'thinking') {
      // 只有仍落在末尾的思考块才算「思考中」；其后一旦出现正文 / 工具 / 子代理步骤，
      // 说明模型已进入下一阶段，标签应回落为「思考过程」。
      out.push({ kind: 'thinking', content: s.content, isStreaming: i === steps.length - 1 })
      continue
    }

    if (s.kind === 'text') {
      out.push({ kind: 'text', content: s.content })
      continue
    }

    if (s.kind === 'agent') {
      out.push({ kind: 'agent', path: s.path })
      continue
    }

    const tc = s.event
    const outcome = tc.toolCallId ? toolResults[tc.toolCallId] : undefined
    out.push({
      kind: 'tool',
      call: {
        id: tc.toolCallId,
        name: tc.toolName ?? 'tool',
        argumentsText:
          typeof tc.arguments === 'object'
            ? JSON.stringify(tc.arguments, null, 2)
            : tc.arguments,
      },
      result: outcome?.content,
      status: outcome ? (outcome.success ? 'success' : 'error') : 'executing',
      showStatus: Boolean(outcome),
      isStreaming: !outcome,
    })
  }

  return out
}

export const StreamingMessage: FC<StreamingMessageProps> = ({ conversationId }) => {
  const isStreaming = useChatStore((s) => s.isStreaming)
  const streamingSteps = useChatStore((s) => s.streamingSteps)
  const streamingToolResults = useChatStore((s) => s.streamingToolResults)
  const agentMap = useChatStore((s) => s.agentMap)
  const streamingStatus = useChatStore((s) => s.streamingStatus)
  const error = useChatStore((s) => s.error)

  const steps = useMemo(
    () => buildStreamingSteps(streamingSteps, streamingToolResults),
    [streamingSteps, streamingToolResults]
  )

  // When the turn finishes we "定格" into the exact layout of the persisted
  // run (Cpu avatar + timestamp), so its timestamp comes from the last user
  // message that started this turn.
  const currentConversation = useConversationStore((s) => s.currentConversation)
  const turnTime = useMemo(() => {
    const msgs = currentConversation?.messages ?? []
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') return msgs[i].createTime
    }
    return ''
  }, [currentConversation?.messages])

  // Show a toast when an error occurs during streaming.
  useEffect(() => {
    if (streamingStatus === 'error' && error) {
      showToast('error', error)
    }
  }, [streamingStatus, error])

  const config = statusConfig[streamingStatus]
  const done = streamingStatus === 'done'

  return (
    <div className="flex flex-col gap-1 fade-in">
      <div className="flex items-start gap-2.5">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent-foreground">
          {done ? (
            <Cpu className="h-3.5 w-3.5" />
          ) : (
            <span className="h-3.5 w-3.5 rounded-full border-2 border-current border-t-transparent animate-spin" />
          )}
        </div>
        <div className="min-w-0 flex-1 pt-0.5">
          <StepTimeline steps={steps} isStreaming={!done && isStreaming} agentMap={agentMap} />

          {!done && streamingStatus !== 'error' ? (
            <div className="mt-1 pl-0">
              <span
                className={`flex items-center gap-1.5 text-xs ${config.text}`}
              >
                {config.label}
              </span>
            </div>
          ) : null}

          {streamingStatus === 'error' && error ? (
            <div className="mt-1 flex items-center gap-1.5 text-xs text-red-500">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              {error}
            </div>
          ) : null}
        </div>
      </div>

      {done ? (
        <div className="flex items-center gap-2 pl-9">
          <span className="text-xs text-muted-foreground">
            {turnTime ? formatTime(turnTime) : ''}
          </span>
        </div>
      ) : null}
    </div>
  )
}

export default StreamingMessage