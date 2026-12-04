import { useEffect, useMemo, useState, type FC, type ReactNode, type TransitionEvent as ReactTransitionEvent } from 'react'
import { usePreviewStore } from '@/stores/previewStore'
import {
  Bot,
  Brain,
  ChevronLeft,
  FileCode,
  LayoutGrid,
  ListChecks,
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
import {
  toolActionIcon,
  IconArtifact,
  IconStatusError,
  IconStatusSuccess,
} from '@/components/icons/NovaIcons'
import {
  getToolLabel,
  STATUS_DOT,
  STATUS_VERB,
} from '@/components/tools/ToolCallCard'
import { formatToolArguments } from '@/components/tools/toolArgs'
import { Spinner } from '@/components/ui'
import { AgentCard } from '@/components/chat/AgentCard'
import { COMMAND_DENIED_PREFIX } from '@shared/types'
import { FileDiffView } from '@/components/chat/FileDiffView'
import { PlanPanel } from '@/components/plan/PlanPanel'
import { PreviewHub } from '@/components/preview/PreviewHub'
import { AllChangesList } from '@/components/preview/AllChangesList'
import { FilePreview } from '@/components/preview/FilePreview'
import { deriveArtifacts } from '@/components/preview/artifacts'
import MarkdownRenderer from '@/components/chat/MarkdownRenderer'
import {
  buildRunSteps,
  buildStreamingSteps,
  splitRuns,
  toInspectedStep,
  LIVE_RUN_KEY,
} from '@/components/chat/StepTimeline'
import type { Message } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// 右栏 = 所点步骤的放大镜
//
// 这里不再是「时间线 / 产物 / 统计」三个各管一摊的 Tab，而是跟随主叙事区里
// 被点中的那一步：显示它的参数与结果。没有选中时右栏停在「总览」（hub），
// 不再有一层「产物聚合列表」——那一层只是把正文里的工具卡又抄了一遍。
//
// 选中项存的是「回合键 + 步骤序号」，每帧按与主时间线**同一套**规则重解析，
// 所以正在思考的那一步会继续长，正在跑的工具会把结果补进右栏。回合已经不在
// 消息流里时（回溯掉了、被新回合取代了），退回点击时存下的快照。
// ──────────────────────────────────────────────────────────────────────────

/** 稳定的空数组：选择器里不能用 `?? []` —— 新引用会让订阅每帧都「变了」。 */
const EMPTY_MESSAGES: Message[] = []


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
  const args = formatToolArguments(tool.argumentsText, tool.name)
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
                    {arg.label}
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
   * 否则回落到当前轮（任务刚结束、从变更入口进来的默认视图）。
   */
  const pickedDiffSummary = usePreviewStore((s) => s.diffSummary)
  const fileChanges = pickedDiffSummary ?? currentFileChanges
  const inspectedStep = usePreviewStore((s) => s.inspectedStep)
  const inspectStep = usePreviewStore((s) => s.inspectStep)
  const previewOpen = usePreviewStore((s) => s.previewOpen)
  const previewView = usePreviewStore((s) => s.previewView)
  const previewResizing = usePreviewStore((s) => s.previewResizing)
  const paneWidth = usePreviewPaneWidth()
  const previewExpanded = usePreviewStore((s) => s.previewExpanded)
  const setPreviewExpanded = usePreviewStore((s) => s.setPreviewExpanded)
  const setPreviewOpen = usePreviewStore((s) => s.setPreviewOpen)
  const closeDiff = usePreviewStore((s) => s.closeDiff)
  const openHub = usePreviewStore((s) => s.openHub)
  const openPlan = usePreviewStore((s) => s.openPlan)
  const previewFile = usePreviewStore((s) => s.previewFile)
  const openDiff = usePreviewStore((s) => s.openDiff)
  const conversationId = currentConversation?.id ?? 0
  const run = useRun(conversationId)
  const streamingSteps = run.steps
  const streamingToolResults = run.toolResults
  // 计划进度只用于页签头部的一行数字：`2/5` 比任何图形都更快被读懂。
  const planCount = run.plan?.length ?? 0
  const planDone = run.plan?.filter((s) => s.status === 'completed').length ?? 0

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

  // 产物索引在这里推导一次：总览的搜索（按文件路径找）与底部读数都取这份。
  const artifacts = useMemo(
    () => deriveArtifacts(messages, liveTurn, toolCallIndex, agentMap),
    [messages, liveTurn, toolCallIndex, agentMap]
  )

  // 变更视图的两种范围：本轮（右栏一直在用的口径）/ 全部（跨轮按文件合并）。
  // 切换轮次时回到「本轮」：用户点开某一轮卡片，期待的是那一轮；停在「全部」会像没反应。
  const [diffScope, setDiffScope] = useState<'turn' | 'all'>('turn')
  const diffTurnKey = usePreviewStore((s) => s.diffTurnKey)
  useEffect(() => {
    setDiffScope('turn')
  }, [diffTurnKey])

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
      // 悬停只给眼睛看：四个字；完整语义留给读屏。
      aria-label={
        previewExpanded
          ? '将工具面板恢复到原来的宽度'
          : '将工具面板铺满整个会话区域，再次点击恢复原宽度'
      }
      title={previewExpanded ? '恢复宽度' : '铺满会话'}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
    >
      {previewExpanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
    </button>
  ) : null

  // 面板开关：关闭整块工具面板（聊天画布占满），重开入口在顶栏。
  // 与展开/恢复是两个独立控件，图标也不同（PanelRightClose vs Minimize2）。
  const panelToggle = (
    <button
      type="button"
      onClick={() => setPreviewOpen(false)}
      aria-expanded={true}
      aria-label="关闭工具面板，聊天画布恢复占满整个会话区域"
      title="关闭面板"
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
    >
      <PanelRightClose className="h-4 w-4" />
    </button>
  )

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
            aria-label="打开工具面板，恢复到关闭前的宽度"
            title="打开面板"
            className="mx-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
          >
            <PanelRightOpen className="h-4 w-4" />
          </button>
        ) : previewView === 'hub' ? (
          <>
            <span className="shrink-0 pl-1 text-muted-foreground">
              <LayoutGrid className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate font-serif text-base font-semibold text-foreground">
              总览
            </span>
            {sizeToggle}
            {panelToggle}
          </>
        ) : previewView === 'file' && previewFile ? (
          <>
            <button
              type="button"
              onClick={openHub}
              aria-label="返回总览"
              title="返回总览"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="shrink-0 text-muted-foreground">
              <FileCode className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
              {previewFile.path.split(/[\\/]/).pop()}
            </span>
            {fileChanges?.files?.some((f) => f.path === previewFile.path) ? (
              <button
                type="button"
                onClick={() => openDiff(fileChanges ?? undefined, undefined)}
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
              >
                看 diff
              </button>
            ) : null}
            {sizeToggle}
            {panelToggle}
          </>
        ) : previewView === 'plan' ? (
          <>
            <button
              type="button"
              // 计划是独立的一页，返回回到总览。
              onClick={openHub}
              aria-label="返回总览"
              title="返回总览"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="shrink-0 text-muted-foreground">
              <ListChecks className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate font-serif text-base font-semibold text-foreground">
              任务计划
            </span>
            {planCount > 0 ? (
              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                {planDone}/{planCount}
              </span>
            ) : null}
            {panelToggle}
          </>
        ) : previewView === 'diff' ? (
          <>
            <button
              type="button"
              // 变更也是独立的一页，返回即回总览（closeDiff 只切视图态，不碰面板开合）。
              onClick={closeDiff}
              aria-label="返回总览"
              title="返回总览"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="shrink-0 text-muted-foreground">
              <IconArtifact className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate font-serif text-base font-semibold text-foreground">
              {diffScope === 'all' ? '全部变更' : `${fileChanges?.totalFiles ?? 0} 个文件已更改`}
            </span>
            {diffScope === 'turn' && fileChanges ? (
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
            {panelToggle}
          </>
        ) : view ? (
          <>
            <button
              type="button"
              // 产物聚合列表已移除：检视器之上就是总览，一步返回。
              onClick={() => inspectStep(null)}
              aria-label="返回总览"
              title="返回总览"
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
            {panelToggle}
          </>
        ) : null}
      </div>

      {bodyShown ? (
        previewView === 'hub' ? (
          // 总览自己管理滚动与底部读数，外层只负责占满剩余高度。
          <div className="flex min-h-0 flex-1 flex-col">
            <PreviewHub
              conversationId={conversationId}
              artifacts={artifacts}
              plan={run.plan}
              fileChanges={fileChanges}
              onOpenPlan={openPlan}
              onOpenDiff={() => openDiff(fileChanges ?? undefined, undefined)}
            />
          </div>
        ) : previewView === 'file' && previewFile ? (
          <>
            <button
              type="button"
              onClick={openHub}
              aria-label="返回总览"
              title="返回总览"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="shrink-0 text-muted-foreground">
              <FileCode className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
              {previewFile.path.split(/[\\/]/).pop()}
            </span>
            {fileChanges?.files?.some((f) => f.path === previewFile.path) ? (
              <button
                type="button"
                onClick={() => openDiff(fileChanges ?? undefined, undefined)}
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
              >
                看 diff
              </button>
            ) : null}
            {sizeToggle}
            {panelToggle}
          </>
        ) : previewView === 'file' && previewFile ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <FilePreview
              path={previewFile.path}
              content={previewFile.content}
              truncated={previewFile.truncated}
            />
          </div>
        ) : previewView === 'plan' ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <PlanPanel conversationId={conversationId} />
          </div>
        ) : previewView === 'diff' ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* 本轮 / 全部：一轮只讲一次改动的口径不变，但「这个会话一共动了哪些文件」
                也需要一个入口 —— 否则只能一轮一轮点开消息后面的卡片。 */}
            <div className="flex shrink-0 items-center gap-0.5 border-b border-border px-2 py-1.5">
              {([
                ['turn', '本轮'],
                ['all', '全部'],
              ] as const).map(([scope, label]) => (
                <button
                  key={scope}
                  type="button"
                  onClick={() => setDiffScope(scope)}
                  aria-pressed={diffScope === scope}
                  className={cn(
                    'rounded-md px-2 py-0.5 text-[11px] transition-colors duration-fast ease-standard',
                    diffScope === scope
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              {diffScope === 'turn' ? (
                <FileDiffView summary={fileChanges} />
              ) : (
                <AllChangesList conversationId={conversationId} />
              )}
            </div>
          </div>
        ) : view ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {/* key 只用 runKey:index —— 同一一步在流式期间其内容每帧都在增长，
                用内容/resolved 引用做 key 会让右栏每帧重播一次动效。 */}
            <div
              key={`${inspectedStep?.runKey}:${inspectedStep?.index}`}
              className="motion-pop-in"
            >
              <InspectorBody view={view} agentMap={agentMap} />
            </div>
          </div>
        ) : null
      ) : null}
    </aside>
  )
}

export default PreviewPane