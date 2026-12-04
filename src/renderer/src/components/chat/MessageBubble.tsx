import { useRunStore } from '@/stores/runStore'
import { memo, useEffect, useMemo, useRef, useState, type FC, type ReactNode } from 'react'
import { AlertTriangle, Check, ChevronRight, Copy, Cpu, ImageOff, Sparkles, Undo2 } from 'lucide-react'
import { IconToolGeneric } from '@/components/icons/NovaIcons'
import { Collapse, Modal, showToast, Tooltip } from '@/components/ui'
import { cn } from '@/utils/cn'
import type { Message, MessageImage, SubAgentRun } from '@shared/types'
import { useChatStore } from '@/stores/chatStore'
import { usePreviewStore } from '@/stores/previewStore'
import { useConversationStore } from '@/stores/conversationStore'
import { findRollbackTargetByMessage, type RollbackTarget } from '@/utils/rollback'
import { buildAgentMapFromRuns, buildToolCallIndex } from '@/utils/subAgentRuns'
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

/** token 数按人类习惯缩写：1234 → 1.2k，123456 → 123k。 */
const formatTokens = (n: number): string =>
  n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n)

/** 金额（元）：小额保留 4 位小数，避免 ¥0.00 看不出差别。 */
const formatCost = (n: number): string => `¥${n.toFixed(4)}`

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

/**
 * 用户消息里的单张附图缩略图。
 *
 * <p>三级取图，依次降级（对应「OSS 到期也要能看」的兜底）：
 * 服务端内联的 data URL → 本机副本（发送时落过盘）→ 「图片已过期」占位。
 * 绝不把破图图标直接甩给用户。</p>
 */
const UserImageThumb: FC<{
  image: MessageImage
  index: number
  single: boolean
  onOpen: (dataUrl: string) => void
}> = ({ image, index, single, onOpen }) => {
  const [src, setSrc] = useState<string | null>(image.dataUrl || null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    setFailed(false)
    if (image.dataUrl) {
      setSrc(image.dataUrl)
      return () => {
        alive = false
      }
    }
    setSrc(null)
    const localPath = image.localPath
    if (!localPath || !window.nova?.readLocalImage) {
      setFailed(true)
      return () => {
        alive = false
      }
    }
    void window.nova
      .readLocalImage(localPath)
      .then((res) => {
        if (!alive) return
        if (res.ok && res.dataUrl) setSrc(res.dataUrl)
        else setFailed(true)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [image.dataUrl, image.localPath])

  const box = single ? 'max-w-[260px]' : 'h-[88px] w-[88px]'

  if (failed || !src) {
    return (
      <div
        className={cn(
          box,
          'flex flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-border bg-surface-sunken px-2 text-center'
        )}
        title={image.localPath ? `原图未保留在本机：${image.localPath}` : '原图未保留在本机'}
      >
        <ImageOff className="h-4 w-4 text-muted-foreground" />
        <span className="text-[10px] leading-tight text-muted-foreground">图片已过期</span>
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={() => onOpen(src)}
      className={cn(
        'group/img relative cursor-zoom-in overflow-hidden rounded-xl border border-border bg-card',
        'transition-[border-color,box-shadow] duration-fast ease-standard',
        'hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
        single ? 'max-w-[260px]' : 'h-[88px] w-[88px]'
      )}
      title={
        image.width && image.height
          ? `${image.width}×${image.height}（点击查看大图）`
          : '点击查看大图'
      }
      aria-label={`查看附图 ${index + 1} 大图`}
    >
      <img
        src={src}
        alt={`附图 ${index + 1}`}
        loading="lazy"
        onError={() => setFailed(true)}
        className={cn('object-cover', single ? 'max-h-40 w-auto' : 'h-full w-full')}
      />
    </button>
  )
}

const UserMessage: FC<{
  message: Message
  highlighted?: boolean
  conversationId?: number
}> = ({ message, highlighted, conversationId }) => {
  const checkpoints = useConversationStore((s) => s.checkpoints)
  const isStreaming = useRunStore((s) =>
    conversationId ? Boolean(s.runs[conversationId]?.isStreaming) : false
  )
  const [copied, setCopied] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState<RollbackTarget | null>(null)
  /** 点击缩略图后的大图预览（data URL）；null 表示关闭。 */
  const [previewImage, setPreviewImage] = useState<string | null>(null)
  // 收窄成局部常量：`message.images` 在下面既用来判空又用来 map，
  // 直接写 `message.images!` 等于用断言骗过类型检查（守卫一旦挪位就崩在渲染里）。
  const images = message.images ?? []
  const imageCount = images.length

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
            否则会被拦成空白（这条曾踩过）。
            展示策略（对齐主流聊天产品的附件区做法）：单图限高 144px，多图收成 3 列方形
            缩略图网格 —— 同一条消息里贴 5 张图也只占两行高度，不再把整屏撑满；
            点任意一张打开大图预览，看细节不必依赖缩略图。 */}
        {imageCount > 0 && (
          <div
            className={cn(
              'max-w-[80%]',
              imageCount === 1 ? 'flex justify-end' : 'grid grid-cols-3 justify-end gap-1.5'
            )}
          >
            {images.map((img, i) => (
              <UserImageThumb
                key={`${message.id}-img-${i}`}
                image={img}
                index={i}
                single={imageCount === 1}
                onOpen={setPreviewImage}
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

      {/* 大图预览：缩略图负责扫一眼，这里才是看细节的地方。复用 Modal 拿 Esc /
          焦点归还 / 遮罩点击关闭，面板本身透明，让图片贴着视口最大化。 */}
      <Modal
        isOpen={previewImage !== null}
        onClose={() => setPreviewImage(null)}
        title="附图预览"
        titleHidden
        size="2xl"
        panelClassName="w-auto max-w-[min(94vw,1100px)] border-0 bg-transparent p-0 shadow-none"
      >
        {previewImage && (
          <img
            src={previewImage}
            alt="附图大图"
            className="max-h-[82vh] w-auto max-w-full rounded-lg object-contain"
          />
        )}
      </Modal>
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
  /**
   * 本回合的子代理骨架（来自服务端，仅已完成/已中断的回合有）。
   *
   * <p>流式回合的子代理活在 chatStore 的 agentMap 里，不经过这里；一旦任务结束、
   * 刷新或重新进入会话，agentMap 就没了 —— 这份落库数据是回放子代理卡片的唯一来源。</p>
   */
  subAgentRuns?: SubAgentRun[]
}

const AgentRunBubbleBase: FC<AgentRunBubbleProps> = ({
  messages,
  runKey,
  isStreaming,
  conversationId,
  subAgentRuns,
}) => {
  // 回放用的 agentMap 与 tool_call 索引：前者画卡片，后者把 sub_agent__* 的工具卡替换掉。
  const replayAgentMap = useMemo(
    () => buildAgentMapFromRuns(subAgentRuns ?? []),
    [subAgentRuns]
  )
  const toolCallIndex = useMemo(() => buildToolCallIndex(subAgentRuns ?? []), [subAgentRuns])
  const steps = useMemo(
    () => buildRunSteps(messages, toolCallIndex),
    [messages, toolCallIndex]
  )
  const [expanded, setExpanded] = useState(false)
  const first = messages[0]
  const interrupted = messages.some((m) => m.status === 'interrupted')

  // 右栏检视器：只认属于本回合的选中项，其余回合的选中与我无关。
  const inspectedStep = usePreviewStore((s) => s.inspectedStep)
  const inspectStep = usePreviewStore((s) => s.inspectStep)
  const selectedIndex =
    inspectedStep && runKey != null && inspectedStep.runKey === runKey
      ? inspectedStep.index
      : null

  const runRef = useRef<HTMLDivElement | null>(null)

  // 完成态折叠：过程步骤（思考 / 工具 / 子代理）收起，只留最终正文；流式期间始终展开全过程。
  const processSteps = useMemo(() => steps.filter((s) => s.kind !== 'text'), [steps])
  const collapsible = processSteps.length > 0
  const collapsed = !isStreaming && collapsible && !expanded

  // 折叠后时间线只渲染正文，但序号必须保留全量序号 —— 否则右栏会检视到另一步。
  const visible = useMemo(() => {
    const pairs = steps.map((step, index) => ({ step, index }))
    if (!collapsed) return pairs
    // 折叠态只留**最后一轮**正文（真正的「最终回答」）。此前这里保留全部 text 步骤：
    // 那时后端把整轮正文合并进最后一条消息，折叠看起来「刚好」只剩一段；正文改为按轮
    // 落库后若不收口，折叠态会把每轮的叙述也摊开，等于没折叠。
    for (let i = pairs.length - 1; i >= 0; i--) {
      if (pairs[i].step.kind === 'text') return [pairs[i]]
    }
    return []
  }, [steps, collapsed])

  // 本轮耗时：按该轮最后一条 assistant 消息 id 回查本地记录。
  // durationEpoch 是「耗时刚写进 localStorage」的信号：回合结束瞬间气泡可能先于写入
  // 挂载，只依赖 messages 的话读到 null 后再也不会更新（会一直显示「已完成」）。
  const durationEpoch = useConversationStore((s) => s.durationEpoch)
  const durationMs = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.role === 'assistant' && message.content) {
        return getRunDuration(message.id)
      }
    }
    return null
  }, [messages, durationEpoch])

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

  // ── 任务计费：把本回合所有消息上的用量合计起来 ──────────────────────
  // 后端把一次回合（多轮工具调用）的全部调用回填到该回合最后一条 assistant 上；
  // 这里按「本 run 的消息 id」取并求和，兼容一条回答跨多条消息的情形。
  const usageByMessage = useConversationStore((s) => s.usageByMessage)
  const runUsage = useMemo(() => {
    let cost = 0
    let priced = true
    let unpricedCalls = 0
    let promptTokens = 0
    let cacheHitTokens = 0
    let completionTokens = 0
    let calls = 0
    let model: string | null = null
    let found = false
    for (const m of messages) {
      const u = usageByMessage[m.id]
      if (!u) continue
      found = true
      cost += u.cost ?? 0
      if (!u.priced) priced = false
      unpricedCalls += u.unpricedCalls
      promptTokens += u.promptTokens
      cacheHitTokens += u.cacheHitTokens
      completionTokens += u.completionTokens
      calls += u.calls
      model = u.model ?? model
    }
    return found
      ? { cost, priced, unpricedCalls, promptTokens, cacheHitTokens, completionTokens, calls, model }
      : null
  }, [messages, usageByMessage])

  // 悬停明细：金额口径一眼可核对（输入含缓存命中、输出、调用次数、模型）
  const usageDetail = runUsage
    ? [
        runUsage.priced ? null : `${runUsage.unpricedCalls} 次调用未定价`,
        `输入 ${formatTokens(runUsage.promptTokens)}（缓存命中 ${formatTokens(runUsage.cacheHitTokens)}）`,
        `输出 ${formatTokens(runUsage.completionTokens)}`,
        `${runUsage.calls} 次调用`,
        runUsage.model
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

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
          onInspectStep={inspectStep}
          isStreaming={isStreaming}
          // 回放子代理：没有骨架时是空对象，行为与改动前完全一致
          agentMap={replayAgentMap}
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
          {/* 任务计费：本回合全部模型调用的合计金额（含缓存命中与加价）。
              未定价的调用不计金额、显示「未定价」，绝不拿半截数字冒充完整费用。 */}
          {runUsage ? (
            <>
              <span className="mx-1 h-3 w-px bg-border" />
              {/* 用量明细较长，且锚点（消耗金额）在操作条靠左位置：
                  居中对齐会让气泡向左溢出窗口、开头被裁。改为左对齐锚点向右展开，
                  并限制最大宽度 + 允许换行，小窗口下也能完整读到。 */}
              <Tooltip
                content={usageDetail}
                position="top"
                align="start"
                className="w-max max-w-[min(560px,calc(100vw-18rem))] whitespace-normal"
              >
                <span className="flex cursor-default items-center gap-1 text-xs text-muted-foreground">
                  <Sparkles className="h-3 w-3" />
                  消耗
                  <span className="font-mono">
                    {runUsage.priced ? formatCost(runUsage.cost) : '未定价'}
                  </span>
                </span>
              </Tooltip>
            </>
          ) : null}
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

/**
 * 两条气泡都 memo：流式期间 MessageList 每个分片都会重渲染，而历史消息的 props
 * 没有任何变化。没有这层，一次回答会把它上方的几百个气泡全部重跑一遍 ——
 * MarkdownRenderer 虽然也 memo 了，但外层每次仍要重建元素、重算派生量。
 */
export const AgentRunBubble = memo(AgentRunBubbleBase)

const MessageBubbleBase: FC<MessageBubbleProps> = ({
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

export const MessageBubble = memo(MessageBubbleBase)

export default MessageBubble