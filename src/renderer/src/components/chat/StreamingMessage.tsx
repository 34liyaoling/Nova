import { useCallback, useEffect, useMemo, useRef, useState, type FC } from 'react'
import { AlertTriangle, Bot, Check, Copy, Cpu, Loader2, Play, Plus, Sparkles } from 'lucide-react'
import { ERROR_CODE_CONTEXT_OVERFLOW } from '@shared/types'
import { useChatStore, useRun, type StreamingStatus } from '@/stores/chatStore'
import { useConversationStore } from '@/stores/conversationStore'
import { showToast } from '@/components/ui'
import { IconWallet } from '@/components/icons/NovaIcons'
import { cn } from '@/utils/cn'
import { formatDuration } from '@/utils/runDuration'
import { StepTimeline, buildStreamingSteps, LIVE_RUN_KEY } from './StepTimeline'
import { ContextCompactionNotice } from './ContextCompactionNotice'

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

/** 金额（元）：与已落库回合的操作条同一口径，小额保留 4 位。 */
const formatCost = (n: number): string => `¥${n.toFixed(4)}`

/** Mapping of streaming status to a small visual indicator. */
const statusConfig: Record<StreamingStatus, { label: string; text: string }> = {
  idle: { label: '等待中', text: 'text-muted-foreground' },
  streaming: { label: '生成中…', text: 'text-muted-foreground' },
  awaiting_tool: { label: '调用工具中…', text: 'text-accent-foreground' },
  cancelling: {
    label: '正在取消…',
    text: 'text-yellow-600 dark:text-yellow-500',
  },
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
  const run = useRun(conversationId)
  const isStreaming = run.isStreaming
  const streamingSteps = run.steps
  const streamingToolResults = run.toolResults
  const agentMap = run.agentMap
  const streamingStatus = run.status
  const error = run.error
  const errorStatus = run.errorStatus
  const errorCode = run.errorCode
  const runStartedAt = run.runStartedAt
  const compactions = run.compactions
  const compactionPending = run.compactionPending
  const continueLastTurn = useChatStore((s) => s.continueLastTurn)
  const startNewConversation = useConversationStore((s) => s.startNewConversation)

  /**
   * 上下文超限：压缩与兜底都已在服务端做完，仍装不进当前模型窗口。
   * 这条错误与「生成中断」有本质区别 —— 继续/重发都会撞同一堵墙，
   * 所以不能给「继续」按钮，只能给出路的入口。
   */
  const contextOverflow = errorCode === ERROR_CODE_CONTEXT_OVERFLOW

  // 右栏产物卡片 → 正文定位。本气泡承接的一律是 'live' 键（含任务结束后的定格态），
  // 命中后把自己的锚点滚到视野中间并短暂高亮 —— 与已落库回合的 AgentRunBubble 同款反馈。
  const stepFocus = useChatStore((s) => s.stepFocus)
  const focusIndex =
    stepFocus && stepFocus.runKey === LIVE_RUN_KEY ? stepFocus.index : null
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [highlightIndex, setHighlightIndex] = useState<number | null>(null)

  const [continuing, setContinuing] = useState(false)

  useEffect(() => {
    if (focusIndex == null || !stepFocus) return
    // 流式气泡不折叠，锚点必定在场，无需展开这一步。
    const el = rootRef.current?.querySelector<HTMLElement>(
      `[data-step-key="${LIVE_RUN_KEY}:${focusIndex}"]`
    )
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setHighlightIndex(focusIndex)
    // stepFocus 进依赖（而非只看 focusIndex）：连点同一张卡片要能重放定位与高亮。
  }, [stepFocus, focusIndex])

  useEffect(() => {
    if (highlightIndex == null) return
    const id = window.setTimeout(() => setHighlightIndex(null), 1600)
    return () => window.clearTimeout(id)
  }, [highlightIndex, stepFocus])

  const steps = useMemo(
    () => buildStreamingSteps(streamingSteps, streamingToolResults),
    [streamingSteps, streamingToolResults]
  )

  // ── 终态操作条（复制 / 消耗 / 由 AI 生成）─────────────────────────────
  //
  // 正常完成的回合本应由落库消息接管（那时操作条挂在持久化助手上）。但接管要等
  // 「消息刷新带回本轮回答」—— 刷新一旦迟到、失败或被并发请求作废，屏幕上留下的
  // 就是这个定格气泡，而它此前只画时间戳：表现为「回合结束没有复制/消耗条，发下
  // 一条消息才出现」。这里把同一条操作条直接画在气泡上，不再把用户可用的操作
  // 绑在一次网络请求是否成功上。
  const answerText = useMemo(
    () =>
      steps
        .map((s) => (s.kind === 'text' ? s.content.trim() : ''))
        .filter(Boolean)
        .join('\n\n'),
    [steps]
  )
  const [answerCopied, setAnswerCopied] = useState(false)
  const copyAnswer = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(answerText)
      setAnswerCopied(true)
      window.setTimeout(() => setAnswerCopied(false), 1500)
    } catch {
      showToast('error', '复制失败，请手动选择文本')
    }
  }

  // 消耗：按后端终态下发的 message_id 直接查用量聚合（与 /usage 的键同源）。
  // 没有 id 时不显示金额 —— 拿上一轮的 id 猜会显示错误金额，比不显示更糟。
  const usageByMessage = useConversationStore((s) => s.usageByMessage)
  const doneMessageId = run.doneMessageId
  const turnUsage = useMemo(() => {
    if (streamingStatus !== 'done' || doneMessageId == null) return null
    return usageByMessage[doneMessageId] ?? null
  }, [streamingStatus, doneMessageId, usageByMessage])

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
  // run (Nova 品牌标 + timestamp), so its timestamp comes from the last user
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
  // 去重：同一会话 + 同一错误文案在一次错误相位内只弹一次（组件会因无关 store
  // 变化反复重渲染，旧写法在重挂载/重入 effect 时可能连弹多份）；离开 error
  // 相位（新一轮开始）后清除指纹，同文案的下一次失败仍会正常提示。
  const toastedErrorRef = useRef<string | null>(null)
  useEffect(() => {
    // 上下文超限不弹 toast：气泡里已经完整展示了带 token 数字的文案与「新建会话」入口，
    // 再弹一条只是重复；空态首条那种「界面已退回首页、气泡被卸载」的情况，
    // 提示由 ChatInput 按 errorCode 单独负责。
    if (streamingStatus === 'error' && error && errorCode !== ERROR_CODE_CONTEXT_OVERFLOW) {
      const fingerprint = `${conversationId}:${error}`
      if (toastedErrorRef.current !== fingerprint) {
        toastedErrorRef.current = fingerprint
        showToast('error', error)
      }
    } else {
      toastedErrorRef.current = null
    }
  }, [streamingStatus, error, errorCode, conversationId])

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

  const config = statusConfig[streamingStatus]
  const failed = streamingStatus === 'error'
  const cancelled = streamingStatus === 'cancelled'
  // 终态：与已落库回合一致的定格形态（静态头像 + 时间戳），不再显示进行中标签。
  const isTerminal = streamingStatus === 'done' || cancelled
  // 只有真正在推进时才转圈；出错停在原地，用静态头像。
  const running = !isTerminal && !failed
  const elapsedMs = useElapsedMs(running, runStartedAt)

  // 首字节之前：请求已发出，但模型一个字都还没吐出来 —— 这段时间花在排队、
  // 读上下文（prefill / 读 KV cache）上。此时沿用「生成中…」是误导：用户会以为
  // 模型已经在写、只是前端没渲染。如实改为「思考中…」，配合上面的已用时长，
  // 让用户知道系统还活着、且知道卡在哪个阶段。
  const awaitingFirstByte =
    running && steps.length === 0 && Object.keys(agentMap).length === 0

  return (
    <div ref={rootRef} className="flex flex-col gap-1.5 fade-in">
      {/* 回合头与已落库回合同一版式：进行中把品牌标换成转圈，名称始终在第一行，
          正文与头共用同一条左边界。 */}
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center">
          {running ? (
            <span className="h-4 w-4 rounded-full border-2 border-current border-t-transparent animate-spin text-foreground" />
          ) : (
            <Cpu className="h-4 w-4 text-foreground" />
          )}
        </span>
        <span className="text-sm font-semibold text-foreground">Nova</span>
      </div>
      <div className="min-w-0">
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

        {/* 本回合内发生的上下文压缩：插在步骤之前，模拟「历史在这里被折叠」的位置感。
            不弹窗、不阻塞，点开才看细节。 */}
        {compactions.map((notice) => (
          <ContextCompactionNotice key={notice.id} notice={notice} />
        ))}

        <StepTimeline
          steps={steps}
          isStreaming={running && isStreaming}
          agentMap={agentMap}
          runKey={LIVE_RUN_KEY}
          selectedIndex={selectedIndex}
          highlightedIndex={highlightIndex}
          onInspectStep={inspectStep}
        />

        {running ? (
          <div className="mt-1 pl-0">
            <span
              className={`flex items-center gap-1.5 text-xs transition-colors duration-base ease-standard ${config.text}`}
            >
              {awaitingFirstByte
                ? compactionPending
                  ? '正在整理上下文…'
                  : '思考中…'
                : config.label}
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

        {/* 出错：错误信息与续作入口同在一行，动作落在用户视线已经所在处。
            这里不再是「重试」——重试会把原回合挪去兄弟分支、界面上直接消失；
            「继续」是追加一条用户消息接着上次写，已产出的半成品始终留在对话里。 */}
        {failed && error ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-red-500">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </span>
            {/* 余额不足（402）：给出直达充值的按钮，打开钱包面板，而不是让用户自己找入口。 */}
            {errorStatus === 402 ? (
              <RecoveryButton
                onClick={() => window.dispatchEvent(new CustomEvent('billing:open-wallet'))}
                icon={<IconWallet className="h-3 w-3" />}
              >
                去充值
              </RecoveryButton>
            ) : null}
            {/* 上下文超限：压缩与兜底都已在服务端做完仍装不下，「继续」只会再撞一次同一堵墙。
                这里只给唯一有效的动作（新建会话），切模型由用户在选择器里自行完成。 */}
            {contextOverflow ? (
              <RecoveryButton
                onClick={startNewConversation}
                icon={<Plus className="h-3 w-3" />}
              >
                新建会话
              </RecoveryButton>
            ) : (
              <RecoveryButton
                onClick={() => void handleContinue()}
                disabled={continuing}
                loading={continuing}
                icon={<Play className="h-3 w-3" />}
              >
                继续
              </RecoveryButton>
            )}
          </div>
        ) : null}
      </div>

      {isTerminal ? (
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {turnTime ? formatTime(turnTime) : ''}
          </span>
        </div>
      ) : null}

      {/* 终态操作条：正常完成时持久化回合会立刻接管（这段被卸载、看不到）；
          刷新没带回落库内容时，则由此保证「回合一结束就能复制、就能看消耗」。 */}
      {streamingStatus === 'done' && answerText ? (
        <div className="mt-0.5 flex items-center gap-1">
          <button
            type="button"
            onClick={() => void copyAnswer()}
            aria-label="复制回答"
            title="复制回答"
            className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-accent/10 hover:text-foreground"
          >
            {answerCopied ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
          {turnUsage ? (
            <>
              <span className="mx-1 h-3 w-px bg-border" />
              <span className="flex cursor-default items-center gap-1 text-xs text-muted-foreground">
                <Sparkles className="h-3 w-3" />
                消耗
                <span className="font-mono">
                  {turnUsage.priced ? formatCost(turnUsage.cost) : '未定价'}
                </span>
              </span>
            </>
          ) : null}
          <span className="ml-auto text-xs text-muted-foreground/70">由 AI 生成</span>
        </div>
      ) : null}
    </div>
  )
}

export default StreamingMessage