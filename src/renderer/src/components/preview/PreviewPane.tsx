import { useEffect, useMemo, useState, type FC, type ReactNode, type TransitionEvent as ReactTransitionEvent } from 'react'
import {
  Bot,
  Brain,
  ChevronLeft,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react'
import { cn } from '@/utils/cn'
import { useConversationStore, hasLandedAnswer } from '@/stores/conversationStore'
import {
  useChatStore,
  useRun,
  type AgentRuntimeNode,
  type InspectedStep,
  type InspectedStepData,
  type InspectedToolInfo,
} from '@/stores/chatStore'
import { usePreviewPaneWidth } from '@/hooks/usePreviewPaneWidth'
import { buildAgentMapFromRuns, buildToolCallIndex } from '@/utils/subAgentRuns'
import { FILE_PATH_TOOLS } from '@/utils/toolCalls'
import {
  toolActionIcon,
  IconArtifact,
  IconStatusError,
  IconStatusSuccess,
} from '@/components/icons/NovaIcons'
import {
  formatArguments,
  getToolLabel,
  STATUS_DOT,
  STATUS_VERB,
} from '@/components/tools/ToolCallCard'
import { Spinner } from '@/components/ui'
import { AgentCard } from '@/components/chat/AgentCard'
import { COMMAND_DENIED_PREFIX } from '@shared/types'
import { FileDiffView } from '@/components/chat/FileDiffView'
import MarkdownRenderer from '@/components/chat/MarkdownRenderer'
import {
  buildRunSteps,
  buildStreamingSteps,
  splitRuns,
  toInspectedStep,
  LIVE_RUN_KEY,
  type TimelineStepData,
} from '@/components/chat/StepTimeline'
import type { Message } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// 右栏 = 所点步骤的放大镜
//
// 这里不再是「时间线 / 产物 / 统计」三个各管一摊的 Tab，而是跟随主叙事区里
// 被点中的那一步：显示它的参数与结果。没有选中时回落为整段对话的产物汇总。
//
// 选中项存的是「回合键 + 步骤序号」，每帧按与主时间线**同一套**规则重解析，
// 所以正在思考的那一步会继续长，正在跑的工具会把结果补进右栏。回合已经不在
// 消息流里时（回溯掉了、被新回合取代了），退回点击时存下的快照。
// ──────────────────────────────────────────────────────────────────────────

/** Names whose arguments usually reference a command. */
const CMD_TOOLS = new Set(['run_command', 'list_directory'])

/** 稳定的空数组：选择器里不能用 `?? []` —— 新引用会让订阅每帧都「变了」。 */
const EMPTY_MESSAGES: Message[] = []

function extractArg(raw: string | undefined, keys: string[]): string | undefined {
  if (!raw) return undefined
  try {
    const obj = JSON.parse(raw)
    for (const k of keys) {
      const v = obj?.[k]
      if (typeof v === 'string') return v
    }
    return undefined
  } catch {
    return undefined
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Fallback body — 产物汇总（无选中时）
// ──────────────────────────────────────────────────────────────────────────

interface DerivedArtifact {
  label: string
  path?: string
  command?: string
  result?: string
  /**
   * 来源步骤的定位键：回合稳定键 + 该步在回合**完整步骤序列**中的序号。
   * 点卡片时按这两个值把正文滚回这一步（见 chatStore.focusStepAt）。
   */
  runKey: string
  index: number
  /**
   * 子代理条目：label 是子代理名、result 是它的回执摘要。
   * 有值时卡片换成子代理图标 —— 子代理与普通工具在汇总里长得一样的话，
   * 「谁干的活」就丢了。
   */
  agentInstanceId?: string
}

/**
 * 把一处工具步骤折成一张产物卡片。
 * 结果直接取步骤上的 result —— buildRunSteps 已按 toolCallId 配好，不再自己配一次。
 */
function toArtifact(
  runKey: string,
  index: number,
  step: Extract<TimelineStepData, { kind: 'tool' }>
): DerivedArtifact {
  const artifact: DerivedArtifact = {
    label: getToolLabel(step.call.name),
    runKey,
    index,
  }
  if (FILE_PATH_TOOLS.has(step.call.name)) {
    artifact.path = extractArg(step.call.argumentsText, ['path'])
  }
  if (CMD_TOOLS.has(step.call.name)) {
    artifact.command = extractArg(step.call.argumentsText, ['command', 'cwd'])
  }
  artifact.result = step.result
  return artifact
}

/**
 * 把一段步骤序列折成产物卡片，步骤序号即卡片上的定位序号。
 *
 * 子代理步骤（`agent`）同样入账：子代理干的活就是这一轮最重要的产物，
 * 只收工具步骤会让人以为「子代理什么都没产出」—— 它的产出在 agentMap 的摘要里，
 * 不在工具结果里。序号与正文时间线同源，点卡片仍能定位到那张子代理卡。
 */
function toolArtifacts(
  runKey: string,
  steps: TimelineStepData[],
  agentMap: Record<string, AgentRuntimeNode>
): DerivedArtifact[] {
  const out: DerivedArtifact[] = []
  steps.forEach((step, index) => {
    if (step.kind === 'tool') {
      out.push(toArtifact(runKey, index, step))
      return
    }
    if (step.kind === 'agent') {
      const node = agentMap[step.instanceId]
      // 节点缺失（骨架还没回来）时不入账：宁可少一条，也不要一张点不到的空卡。
      if (!node) return
      out.push({
        label: node.agentName,
        result: node.summary,
        runKey,
        index,
        agentInstanceId: step.instanceId,
      })
    }
  })
  return out
}

/**
 * 汇总整段对话的产物（= 工具调用）。
 *
 * 走 splitRuns + buildRunSteps，而不是自己再解析一遍消息：卡片上的序号必须与正文
 * 时间线渲染的序号**同源**，否则点卡片会定位到另一步。分组规则、步骤序、结果配对
 * 三件事都交给那一套，这里只做筛选与投影。
 *
 * `live` 非空时（状态非 idle，含已结束的 `done` —— 它不等于 idle），末尾那个助手回合
 * 由流式气泡定格渲染：它的步骤键是 `live:N`、序号来自 buildStreamingSteps，落库副本
 * 不进正文。因此可见范围必须按 MessageList.displayItems 的同一条规则截断，并把该轮
 * 产物改从 live.steps 生成 —— 否则卡片点下去找不到锚点、静默失效。
 */
function deriveArtifacts(
  messages: Message[],
  live: { steps: TimelineStepData[] } | null,
  /** 子代理骨架的 `tool_call_id → instanceId` 索引：把 sub_agent__* 工具卡换成子代理条目。 */
  toolCallIndex: Map<string, string>,
  /** 子代理扁平节点索引（回放骨架 + 流式节点合并），条目正文从这里取。 */
  agentMap: Record<string, AgentRuntimeNode>
): DerivedArtifact[] {
  const items = splitRuns(messages)

  let end = items.length
  if (live) {
    let lastUserIdx = -1
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === 'user') lastUserIdx = i
    }
    // 与 displayItems 一致：没有用户消息时正文列表为空，只剩流式气泡那一轮。
    end = lastUserIdx >= 0 ? lastUserIdx + 1 : 0
  }

  const out: DerivedArtifact[] = []
  for (const group of items.slice(0, end)) {
    if (group.kind !== 'run') continue
    // 必须与正文时间线传同一个索引：不传的话 sub_agent__* 会以工具卡身份入场，
    // 汇总里就是一条名叫 `sub_agent__coding_agent` 的「工具」，等于没汇总。
    out.push(
      ...toolArtifacts(group.runKey, buildRunSteps(group.messages, toolCallIndex), agentMap)
    )
  }
  // 流式回合排在最后，追加在后面即保持时间顺序。
  if (live) out.push(...toolArtifacts(LIVE_RUN_KEY, live.steps, agentMap))
  return out
}

const ArtifactSummary: FC<{
  messages: Message[]
  live: { steps: TimelineStepData[] } | null
  /**
   * 子代理的 `tool_call_id → instanceId` 索引与节点表，**由父级传入**。
   *
   * 必须由父级给而非这里自算：同一份索引也要用于 `resolved` 把卡片序号解析回
   * 步骤（两处各建一份，等于把「序号怎么来的」写了两遍，迟早分叉）。
   */
  toolCallIndex: Map<string, string>
  agentMap: Record<string, AgentRuntimeNode>
}> = ({ messages, live, toolCallIndex, agentMap }) => {
  const artifacts = useMemo(
    () => deriveArtifacts(messages, live, toolCallIndex, agentMap),
    [messages, live, toolCallIndex, agentMap]
  )
  const focusStepAt = useChatStore((s) => s.focusStepAt)

  if (artifacts.length === 0) {
    return <NoData text="这段对话还没有产物或工具调用" />
  }

  return (
    <div className="space-y-2">
      {artifacts.map((a) => (
        <button
          key={`${a.runKey}:${a.index}`}
          type="button"
          onClick={() => focusStepAt(a.runKey, a.index)}
          title="点击定位到这一步"
          className="block w-full rounded-lg border border-border bg-card px-3 py-2.5 text-left text-xs shadow-elevation-1 transition-colors duration-fast ease-standard hover:border-primary/40 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          <div className="flex items-center gap-1.5">
            {a.agentInstanceId ? (
              <Bot className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <IconArtifact className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="font-medium text-foreground">
              {a.agentInstanceId ? `子代理 · ${a.label}` : a.label}
            </span>
          </div>
          {a.path ? (
            <p className="mt-1 truncate font-mono text-muted-foreground">
              {a.path}
            </p>
          ) : null}
          {a.command ? (
            <p className="mt-1 truncate font-mono text-muted-foreground">
              {a.command}
            </p>
          ) : null}
          {/* 结果行恒定存在：无结果时显示「—」，不留空行（0 与「没有」是两件事）。
              子代理条目没有 path/command，此前结果缺失就整张卡只剩一个标题。 */}
          <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-muted-foreground">
            {a.result?.trim() ? a.result : '—'}
          </p>
        </button>
      ))}
    </div>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// Inspector parts
// ──────────────────────────────────────────────────────────────────────────

/** 无数据一律显示破折号 —— 0 与「没有」是两件事。 */
const NoData: FC<{ text?: string }> = ({ text }) => (
  <p className="text-xs text-muted-foreground">{text ?? '—'}</p>
)

const Section: FC<{ title: string; children: ReactNode }> = ({
  title,
  children,
}) => (
  <section>
    <p className="mb-1.5 text-xs font-medium text-muted-foreground">{title}</p>
    {children}
  </section>
)

const ToolInspector: FC<{ tool: InspectedToolInfo }> = ({ tool }) => {
  const args = formatArguments(tool.argumentsText)
  const Icon = toolActionIcon(tool.name)
  const { status } = tool
  const result = tool.result?.trim()
  // 与主时间线同一口径：策略拦截用中性色（可操作），红色只给真正的执行失败。
  const policyDenied = status === 'error' && Boolean(result?.includes(COMMAND_DENIED_PREFIX))

  return (
    <div className="space-y-4">
      {/* 动作 + 状态：与主时间线的卡片同源，读到的永远是同一句话 */}
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'flex h-6 w-6 shrink-0 items-center justify-center rounded-md',
            status === 'error' && !policyDenied
              ? 'text-red-500'
              : 'text-muted-foreground'
          )}
        >
          <Icon className="h-3.5 w-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-foreground">
          {getToolLabel(tool.name)}
        </span>
        <span
          className={cn(
            'flex shrink-0 items-center gap-1 text-xs',
            policyDenied ? 'text-muted-foreground' : STATUS_DOT[status]
          )}
        >
          {status === 'executing' ? <Spinner size="sm" /> : null}
          {status === 'success' ? <IconStatusSuccess className="h-3.5 w-3.5" /> : null}
          {status === 'error' ? <IconStatusError className="h-3.5 w-3.5" /> : null}
          {policyDenied ? '已拦截' : STATUS_VERB[status]}
        </span>
      </div>

      <Section title="参数">
        {args.length > 0 ? (
          <dl className="space-y-1.5">
            {args.map((arg) => {
              const multiline = arg.value.includes('\n') || arg.value.length > 80
              return (
                <div key={arg.key} className="flex gap-2 text-xs">
                  <dt className="w-14 shrink-0 text-muted-foreground">
                    {arg.key}
                  </dt>
                  <dd
                    className={cn(
                      'min-w-0 flex-1 break-all font-mono text-foreground',
                      multiline &&
                        'max-h-56 overflow-auto whitespace-pre-wrap leading-relaxed'
                    )}
                  >
                    {arg.value}
                  </dd>
                </div>
              )
            })}
          </dl>
        ) : (
          <NoData />
        )}
      </Section>

      <Section title="结果">
        {result ? (
          <pre
            className={cn(
              'max-h-[420px] overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-sunken px-3 py-2 font-mono text-xs leading-relaxed',
              policyDenied
                ? 'text-muted-foreground'
                : status === 'error'
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-foreground'
            )}
          >
            {result}
          </pre>
        ) : (
          <NoData />
        )}
      </Section>
    </div>
  )
}

const InspectorBody: FC<{
  view: InspectedStepData
  agentMap: Record<string, AgentRuntimeNode>
}> = ({ view, agentMap }) => {
  if (view.kind === 'tool') {
    return view.tool ? <ToolInspector tool={view.tool} /> : <NoData />
  }

  if (view.kind === 'thinking') {
    const content = view.content ?? ''
    if (!content.trim()) return <NoData />
    return (
      <pre className="whitespace-pre-wrap break-words rounded-md bg-surface-sunken px-3 py-2 text-[13px] italic leading-relaxed text-muted-foreground">
        {content}
      </pre>
    )
  }

  if (view.kind === 'agent') {
    const node = view.agentInstanceId ? agentMap[view.agentInstanceId] : undefined
    if (!node) return <NoData />
    return <AgentCard node={node} agentMap={agentMap} />
  }

  // kind === 'text'
  const content = view.content ?? ''
  if (!content.trim()) return <NoData />
  return <MarkdownRenderer content={content} />
}

// ──────────────────────────────────────────────────────────────────────────
// Pane shell
// ──────────────────────────────────────────────────────────────────────────

const STEP_TITLE: Record<InspectedStepData['kind'], string> = {
  tool: '工具调用',
  thinking: '思考',
  text: '回复',
  agent: '子代理',
}

function StepIcon({ view }: { view: InspectedStepData }) {
  if (view.kind === 'tool') {
    const Icon = toolActionIcon(view.tool?.name)
    return <Icon className="h-4 w-4" />
  }
  if (view.kind === 'thinking') return <Brain className="h-4 w-4" />
  if (view.kind === 'agent') return <Bot className="h-4 w-4" />
  return <MessageSquare className="h-4 w-4" />
}

export const PreviewPane: FC = () => {
  const currentConversation = useConversationStore((s) => s.currentConversation)
  const currentFileChanges = useConversationStore((s) => s.fileChanges)
  /**
   * 右栏展示哪一轮的变更：点了历史轮次的卡片就用那一轮的 summary，
   * 否则回落到当前轮（任务刚结束、从产物汇总进来的默认视图）。
   */
  const pickedDiffSummary = useChatStore((s) => s.diffSummary)
  const fileChanges = pickedDiffSummary ?? currentFileChanges
  const inspectedStep = useChatStore((s) => s.inspectedStep)
  const inspectStep = useChatStore((s) => s.inspectStep)
  const previewOpen = useChatStore((s) => s.previewOpen)
  const previewView = useChatStore((s) => s.previewView)
  const previewResizing = useChatStore((s) => s.previewResizing)
  const paneWidth = usePreviewPaneWidth()
  const previewExpanded = useChatStore((s) => s.previewExpanded)
  const setPreviewExpanded = useChatStore((s) => s.setPreviewExpanded)
  const togglePreview = useChatStore((s) => s.togglePreview)
  const setPreviewOpen = useChatStore((s) => s.setPreviewOpen)
  const closeDiff = useChatStore((s) => s.closeDiff)
  const conversationId = currentConversation?.id ?? 0
  const run = useRun(conversationId)
  const streamingSteps = run.steps
  const streamingToolResults = run.toolResults

  // 注意：空数组兜底不能写进 selector —— 每次返回新引用会让 store 订阅永远「变了」。
  const messages = currentConversation?.messages ?? EMPTY_MESSAGES

  // 末尾那一轮由流式气泡承接时的步骤序列（键固定 'live'）。见 deriveArtifacts 的说明：
  // 状态停在 `done` 也算 —— 但只在落库副本还没进列表时才算：消息列表已改成「落库即接管」，
  // 这边必须跟着同一判据，否则正文是持久化回合、产物卡片却按流式序号定位，点下去会错位。
  const persistedAnswerReady = useMemo(
    () => run.status === 'done' && hasLandedAnswer(messages, run.doneMessageId),
    [run.status, messages, run.doneMessageId]
  )
  const liveTurn = useMemo(() => {
    if (run.status === 'idle' || persistedAnswerReady) return null
    return { steps: buildStreamingSteps(streamingSteps, streamingToolResults) }
  }, [run.status, streamingSteps, streamingToolResults, persistedAnswerReady])

  // 子代理索引提到这里（原本只在 ArtifactSummary 内部）：
  // `resolved` 也要用它把步骤序列解析成与卡片序号**同一套**的形状。
  // 否则汇总卡片按「含子代理步」的序号给出 index，这边却按「子代理仍是工具卡」
  // 的序列去取，点子代理卡片会检视到隔壁那一步。
  const subAgentRuns = useConversationStore((s) => s.subAgentRuns)
  const replayAgentMap = useMemo(() => buildAgentMapFromRuns(subAgentRuns), [subAgentRuns])
  const toolCallIndex = useMemo(() => buildToolCallIndex(subAgentRuns), [subAgentRuns])
  // 正在跑的回合：骨架要等回合结束才落库，流式期间的节点只存在于运行时 agentMap。
  const agentMap = useMemo(
    () => ({ ...replayAgentMap, ...run.agentMap }),
    [replayAgentMap, run.agentMap]
  )

  // 按选中项重新解析当前内容；回合已不在消息流里则退回点击时的快照。
  const resolved = useMemo(() => {
    if (!inspectedStep) return null
    const { runKey, index } = inspectedStep

    if (runKey === LIVE_RUN_KEY) {
      const step = buildStreamingSteps(streamingSteps, streamingToolResults)[index]
      return step ? toInspectedStep(runKey, index, step) : null
    }

    for (const group of splitRuns(messages)) {
      if (group.kind !== 'run' || group.runKey !== runKey) continue
      const step = buildRunSteps(group.messages, toolCallIndex)[index]
      return step ? toInspectedStep(runKey, index, step) : null
    }
    return null
  }, [inspectedStep, messages, streamingSteps, streamingToolResults, toolCallIndex])

  const view: InspectedStep | InspectedStepData | null = inspectedStep
    ? (resolved ?? inspectedStep)
    : null

  // 正文延迟挂载/即刻卸载，治「收起再展开卡顿」：
  // diff/检视器内容很重（大段 unified diff、代码高亮），若跟着宽度一起从
  // 40px 重排到 340px+，过渡的每一帧都在重新排版，肉眼就是掉帧卡顿。
  // 策略：收起瞬间卸载正文，宽度动画只动空面板；展开动画走完再挂载，
  // 内容一次性按最终宽度排版并播 pop-in。previewOpen 与 bodyShown 长期同值，
  // 只在 180ms 过渡窗口内分离。
  const [bodyShown, setBodyShown] = useState(previewOpen)
  useEffect(() => {
    if (!previewOpen) {
      // 收起：立即卸载正文，宽度动画只动空面板。
      setBodyShown(false)
      return
    }
    // 展开的正常路径是 onTransitionEnd（宽度动画走完再挂载）。
    // 这个定时器是兜底：过渡被中途取消（例如动画进行中介入了宽度拖拽，
    // transition 类被摘掉）时 transitionend 不触发，不能让正文永远挂不上。
    const fallback = setTimeout(() => setBodyShown(true), 250)
    return () => clearTimeout(fallback)
  }, [previewOpen])
  const handleWidthTransitionEnd = (
    event: ReactTransitionEvent<HTMLElement>
  ): void => {
    if (event.propertyName !== 'width') return
    setBodyShown(previewOpen)
  }

  // Esc 收起展开态：只在展开态挂监听；焦点在输入框/可编辑区时不拦（聊天框的
  // Esc 有自己的语义，不能因为右栏铺满就被吞掉）。
  useEffect(() => {
    if (!previewExpanded) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target
      if (target instanceof HTMLElement) {
        if (
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable
        ) {
          return
        }
      }
      setPreviewExpanded(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [previewExpanded, setPreviewExpanded])

  // 右栏铺满/恢复。图标随状态切换，与面板折叠按钮分开摆放（同一行、最右侧）。
  const sizeToggle = previewOpen ? (
    <button
      type="button"
      onClick={() => setPreviewExpanded(!previewExpanded)}
      aria-expanded={previewExpanded}
      aria-label={previewExpanded ? '收起' : '展开'}
      title={previewExpanded ? '收起，恢复面板原宽度' : '展开，铺满会话主区域'}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
    >
      {previewExpanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
    </button>
  ) : null

  return (
    <aside
      // 展开态交给 flex-1 吃掉聊天画布让出的宽度；不写死像素，也就没有测量与抖动。
      style={previewExpanded ? undefined : { width: paneWidth }}
      onTransitionEnd={handleWidthTransitionEnd}
      className={cn(
        // 右栏同左栏：与顶栏同底色连成一整块轨道、不画分界线，Mica 可用时一起让开
        // 材质（此前只有左栏让开、右栏铺实色，两栏观感本就不一致）。
        // 注意：右栏刻意保持「无容器」观感，宽度拖拽只改这一个 width，
        // 不套外框、不加底色/描边。宽度口径统一走 usePreviewPaneWidth：
        // 折叠 40px / 检视器 340px / diff 360–660px 自适应 / 用户自定义 px。
        'mica-surface flex flex-col',
        previewExpanded ? 'min-w-0 flex-1' : 'shrink-0',
        // 拖拽中关掉宽度过渡，否则宽度会迟滞于鼠标；开合/双击复位时保留动效。
        // 120ms（duration-fast）覆盖开合与双击复位；偏好减少动态效果时完全不加动画。
        !previewResizing &&
          'transition-[width] duration-fast ease-standard motion-reduce:transition-none'
      )}
    >
      <div className="flex h-11 shrink-0 items-center gap-1 px-2">
        {!previewOpen ? (
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            aria-label="展开面板"
            title="展开面板"
            className="mx-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
          >
            <PanelRightOpen className="h-4 w-4" />
          </button>
        ) : previewView === 'diff' ? (
          <>
            <button
              type="button"
              // 返回产物汇总/进入 diff 前的步骤检视器（closeDiff 只切视图态）。
              onClick={closeDiff}
              aria-label="返回产物汇总"
              title="返回产物汇总"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="shrink-0 text-muted-foreground">
              <IconArtifact className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate font-serif text-base font-semibold text-foreground">
              {fileChanges?.totalFiles ?? 0} 个文件已更改
            </span>
            {fileChanges ? (
              <span className="shrink-0 font-mono text-xs">
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{fileChanges.totalAdditions}
                </span>{' '}
                <span className="text-red-500 dark:text-red-400">
                  -{fileChanges.totalDeletions}
                </span>
              </span>
            ) : null}
            {sizeToggle}
            <button
              type="button"
              // 只折叠、不退出 diff：再展开必须还是这份文件修改明细。
              // 视图归位只发生在切换会话（clearInspectedStep）时。
              onClick={() => setPreviewOpen(false)}
              aria-label="收起面板"
              title="收起面板"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <PanelRightClose className="h-4 w-4" />
            </button>
          </>
        ) : view ? (
          <>
            <button
              type="button"
              onClick={() => inspectStep(null)}
              aria-label="返回产物汇总"
              title="返回产物汇总"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="shrink-0 text-muted-foreground">
              <StepIcon view={view} />
            </span>
            <span className="min-w-0 flex-1 truncate font-serif text-base font-semibold text-foreground">
              {view.kind === 'tool'
                ? getToolLabel(view.tool?.name)
                : STEP_TITLE[view.kind]}
            </span>
            {sizeToggle}
            <button
              type="button"
              onClick={togglePreview}
              aria-label="收起面板"
              title="收起面板"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <PanelRightClose className="h-4 w-4" />
            </button>
          </>
        ) : (
          <>
            <span className="shrink-0 pl-1 text-muted-foreground">
              <IconArtifact className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate font-serif text-base font-semibold text-foreground">
              产物汇总
            </span>
            {sizeToggle}
            <button
              type="button"
              onClick={togglePreview}
              aria-label="收起面板"
              title="收起面板"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <PanelRightClose className="h-4 w-4" />
            </button>
          </>
        )}
      </div>

      {bodyShown ? (
        previewView === 'diff' ? (
          // 文件变更：直接铺满右栏正文（列表 + unified diff 自带滚动）。
          <FileDiffView summary={fileChanges} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {/* key 只用 runKey:index —— 同一一步在流式期间其内容每帧都在增长，
                用内容/resolved 引用做 key 会让右栏每帧重播一次动效。 */}
            <div
              key={
                inspectedStep
                  ? `${inspectedStep.runKey}:${inspectedStep.index}`
                  : 'summary'
              }
              className="motion-pop-in"
            >
              {messages.length === 0 && !inspectedStep ? (
                <div className="flex flex-col items-center justify-center gap-2 px-4 pt-14 text-center">
                  <div className="flex h-10 w-10 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-elevation-1">
                    <PanelRightOpen className="h-5 w-5" />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    点时间线上任意一步，这里会展开那一步的参数与结果。
                  </p>
                </div>
              ) : view ? (
                <InspectorBody view={view} agentMap={agentMap} />
              ) : (
                <ArtifactSummary
                  messages={messages}
                  live={liveTurn}
                  toolCallIndex={toolCallIndex}
                  agentMap={agentMap}
                />
              )}
            </div>
          </div>
        )
      ) : null}
    </aside>
  )
}

export default PreviewPane