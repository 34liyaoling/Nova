import { useCallback, useEffect, useMemo, useState, type FC } from 'react'
import {
  AlertTriangle,
  Bot,
  Cpu,
  Loader2,
  Play,
  RotateCcw,
} from 'lucide-react'
import { useChatStore, type StreamingStatus } from '@/stores/chatStore'
import { useConversationStore } from '@/stores/conversationStore'
import { showToast } from '@/components/ui'
import { cn } from '@/utils/cn'
import { formatDuration } from '@/utils/runDuration'
import { StepTimeline, buildStreamingSteps, LIVE_RUN_KEY } from './StepTimeline'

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
  cancelled: { label: '已中断', text: 'text-yellow-600 dark:text-yellow-500' },
  done: { label: '已完成', text: 'text-green-500' },
}

/** 行内恢复按钮：与时间线同宽、次级视觉，不使用主色，避免与「发送」争夺注意力。 */
const RecoveryButton: FC<{
  onClick: () => void
  disabled?: boolean
  loading?: boolean
  icon: JSX.Element
  children: string
}> = ({ onClick, disabled, loading, icon, children }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-xs text-foreground shadow-elevation-1 transition-colors duration-fast ease-standard hover:border-primary/40 hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-60"
  >
    {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : icon}
    {children}
  </button>
)

/**
 * 流式期间的已用时长（毫秒）；非进行中返回 null。
 *
 * 此前只有任务结束才显示「用时 X」，进行中没有任何时间反馈 —— 遇到长思考或长工具调用时，
 * 用户无法区分「还在动」和「已经卡住」。1 秒粒度足够：这里的作用是证明还活着，不是精确计时。
 */
function useElapsedMs(active: boolean, startedAt: number | null): number | null {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!active || startedAt == null) return
    const id = window.setInterval(() => tick((n) => n + 1), 1000)
    return () => window.clearInterval(id)
  }, [active, startedAt])
  if (!active || startedAt == null) return null
  return Date.now() - startedAt
}

export const StreamingMessage: FC<StreamingMessageProps> = ({ conversationId }) => {
  const isStreaming = useChatStore((s) => s.isStreaming)
  const streamingSteps = useChatStore((s) => s.streamingSteps)
  const streamingToolResults = useChatStore((s) => s.streamingToolResults)
  const agentMap = useChatStore((s) => s.agentMap)
  const streamingStatus = useChatStore((s) => s.streamingStatus)
  const error = useChatStore((s) => s.error)
  const runStartedAt = useChatStore((s) => s.runStartedAt)
  const continueLastTurn = useChatStore((s) => s.continueLastTurn)
  const retryLastTurn = useChatStore((s) => s.retryLastTurn)

  const [retrying, setRetrying] = useState(false)
  const [continuing, setContinuing] = useState(false)

  const steps = useMemo(
    () => buildStreamingSteps(streamingSteps, streamingToolResults),
    [streamingSteps, streamingToolResults]
  )

  // 右栏检视器：流式回合的键固定为 'live'。选中项存的是序号，这里每帧按同一套
  // 规则重解析，所以检视中的思考会继续长、正在跑的工具会把结果补进右栏。
  const inspectedStep = useChatStore((s) => s.inspectedStep)
  const inspectStep = useChatStore((s) => s.inspectStep)
  const selectedIndex =
    inspectedStep && inspectedStep.runKey === LIVE_RUN_KEY
      ? inspectedStep.index
      : null

  // 并行子代理总览。后端 sub-agent.parallel.limit 默认 5，并发是常态；但只有 1 个时
  // 它自己的卡片就是全部信息，总览反而成噪音，所以 ≥2 才出现。
  // 含「排队中」：只显示正在跑的那批会漏掉已派发、还在等槽位的子代理，而这恰恰最需要交代。
  const activeAgents = useMemo(
    () =>
      Object.values(agentMap).filter(
        (n) => n.status === 'running' || n.status === 'queued'
      ),
    [agentMap]
  )
  const queuedCount = useMemo(
    () => activeAgents.filter((n) => n.status === 'queued').length,
    [activeAgents]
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

  const handleContinue = useCallback(async () => {
    if (conversationId <= 0) return
    setContinuing(true)
    try {
      await continueLastTurn(conversationId)
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : '继续失败，请稍后再试'
      )
    } finally {
      setContinuing(false)
    }
  }, [continueLastTurn, conversationId])

  const handleRetry = useCallback(async () => {
    if (conversationId <= 0) return
    setRetrying(true)
    try {
      await retryLastTurn(conversationId)
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : '重试失败，请稍后再试'
      )
    } finally {
      setRetrying(false)
    }
  }, [retryLastTurn, conversationId])

  const config = statusConfig[streamingStatus]
  const failed = streamingStatus === 'error'
  const cancelled = streamingStatus === 'cancelled'
  // 终态：与已落库回合一致的定格形态（静态头像 + 时间戳），不再显示进行中标签。
  const isTerminal = streamingStatus === 'done' || cancelled
  // 只有真正在推进时才转圈；出错停在原地，用静态头像。
  const running = !isTerminal && !failed
  const elapsedMs = useElapsedMs(running, runStartedAt)

  return (
    <div className="flex flex-col gap-1 fade-in">
      <div className="flex items-start gap-2.5">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent-foreground">
          {running ? (
            <span className="h-3.5 w-3.5 rounded-full border-2 border-current border-t-transparent animate-spin" />
          ) : (
            <Cpu className="h-3.5 w-3.5" />
          )}
        </div>
        <div className="min-w-0 flex-1 pt-0.5">
          {/* 并行子代理总览：≥2 个时才出现，让用户一眼知道「同时几件事在做、几个在等」 */}
          {activeAgents.length >= 2 ? (
            <div className="motion-pop-in mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border bg-surface-sunken px-2.5 py-1.5">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Bot className="h-3.5 w-3.5 shrink-0" />
                {queuedCount > 0
                  ? `${activeAgents.length} 个子代理 · ${queuedCount} 个排队中`
                  : `${activeAgents.length} 个子代理执行中`}
              </span>
              <span className="flex flex-wrap items-center gap-1">
                {activeAgents.map((node) => {
                  const queued = node.status === 'queued'
                  return (
                    <span
                      key={node.instanceId}
                      className={cn(
                        'flex items-center gap-1 rounded-full bg-card px-1.5 py-0.5 text-[11px]',
                        queued ? 'text-muted-foreground' : 'text-foreground'
                      )}
                    >
                      <span
                        className={cn(
                          'h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-base ease-standard',
                          queued ? 'bg-muted-foreground/40' : 'animate-pulse bg-primary'
                        )}
                      />
                      <span className="max-w-[140px] truncate">{node.agentName}</span>
                    </span>
                  )
                })}
              </span>
            </div>
          ) : null}

          <StepTimeline
            steps={steps}
            isStreaming={running && isStreaming}
            agentMap={agentMap}
            runKey={LIVE_RUN_KEY}
            selectedIndex={selectedIndex}
            onInspectStep={inspectStep}
          />

          {running ? (
            <div className="mt-1 pl-0">
              <span
                className={`flex items-center gap-1.5 text-xs transition-colors duration-base ease-standard ${config.text}`}
              >
                {config.label}
                {/* 进行中的已用时：长思考 / 长工具调用时用来区分「还在动」和「已卡住」。
                    等宽数字避免每秒刷新时宽度抖动。 */}
                {elapsedMs != null ? (
                  <span className="font-mono text-muted-foreground">
                    · {formatDuration(elapsedMs)}
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}

          {/* 中断：保留已产出的过程，并给出续作入口 */}
          {cancelled ? (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="flex items-center gap-1.5 text-xs text-yellow-600 dark:text-yellow-500">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                已中断
              </span>
              <RecoveryButton
                onClick={() => void handleContinue()}
                disabled={continuing}
                loading={continuing}
                icon={<Play className="h-3 w-3" />}
              >
                继续
              </RecoveryButton>
            </div>
          ) : null}

          {/* 出错：错误信息与重试入口同在一行，动作落在用户视线已经所在处 */}
          {failed && error ? (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="flex min-w-0 items-center gap-1.5 text-xs text-red-500">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words">{error}</span>
              </span>
              <RecoveryButton
                onClick={() => void handleRetry()}
                disabled={retrying}
                loading={retrying}
                icon={<RotateCcw className="h-3 w-3" />}
              >
                重试
              </RecoveryButton>
            </div>
          ) : null}
        </div>
      </div>

      {isTerminal ? (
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