import { type FC } from 'react'
import { Sparkles } from 'lucide-react'
import { parseToolCalls, type ParsedToolCall } from '@/utils/toolCalls'
import type { Message } from '@shared/types'
import type {
  AgentRuntimeNode,
  InspectedStep,
  StreamStep,
  ToolExecOutcome,
} from '@/stores/chatStore'
import MarkdownRenderer from './MarkdownRenderer'
import { ReasoningPanel } from './ReasoningPanel'
import { ToolCallCard, type ToolCallStatus } from '../tools/ToolCallCard'
import { TimelineStep } from './TimelineStep'
import { AgentCard } from './AgentCard'
import { cn } from '@/utils/cn'

// ──────────────────────────────────────────────────────────────────────────
// Step model — the ordered units of a single assistant message:
//   thinking → tool-1 → tool-2 → … → text
// ──────────────────────────────────────────────────────────────────────────

export type TimelineStepData =
  | { kind: 'thinking'; content: string; isStreaming?: boolean }
  | {
      kind: 'tool'
      call: ParsedToolCall
      result?: string
      status: ToolCallStatus
      showStatus: boolean
      isStreaming?: boolean
    }
  | { kind: 'text'; content: string }
  | { kind: 'agent'; instanceId: string }

/** Detect backend-persisted failed tool results: "Error: ..." */
function isErrorResult(content: string): boolean {
  return /^Error\b/i.test(content.trim())
}

function buildToolStep(
  call: ParsedToolCall,
  result?: string,
  showStatus = false
): TimelineStepData {
  let status: ToolCallStatus = 'pending'
  if (result && result.trim().length > 0) {
    status = isErrorResult(result) ? 'error' : 'success'
  }
  return {
    kind: 'tool',
    call,
    result,
    status,
    showStatus: showStatus && Boolean(result),
  }
}

/**
 * Build the ordered step list for a whole agent run — the consecutive
 * assistant + tool messages that follow one user message.
 *
 * Steps from every assistant message in the run are appended in order, so a
 * single "思考 → 执行 → 思考 → 执行 → 回答" cycle renders as ONE continuous
 * timeline instead of being split into per-message segments.
 *
 * Tool results are matched to their tool calls by `toolCallId` across the run.
 *
 * @param toolCallToAgent 子代理落库骨架的 `tool_call_id → instanceId` 索引。
 *   命中时把那条 `sub_agent__*` 工具卡**替换**成子代理卡片（顺序天然正确，
 *   因为工具调用在消息里的顺序就是派发顺序）。没有它，回放会看到两张卡描述同一件事。
 */
export function buildRunSteps(
  messages: Message[],
  toolCallToAgent?: Map<string, string>
): TimelineStepData[] {
  const steps: TimelineStepData[] = []

  // Collect every tool result keyed by its tool-call id.
  const resultsByCallId = new Map<string, string>()
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId && m.content) {
      resultsByCallId.set(m.toolCallId, m.content)
    }
  }

  // Flatten each assistant message's steps in chronological order.
  for (const m of messages) {
    if (m.role !== 'assistant') continue

    if (m.reasoning && m.reasoning.trim()) {
      steps.push({ kind: 'thinking', content: m.reasoning })
    }

    // 一条 assistant 消息代表**一次下游响应**，模型总是「先叙述、再发起工具调用」，
    // 所以正文必须排在本条消息的工具卡之前。若放到工具之后，带工具调用的那一轮
    // 的叙述会被压到工具卡下面 —— 实时流里位置是对的，一落库回放就错位。
    if (m.content && m.content.trim()) {
      steps.push({ kind: 'text', content: m.content })
    }

    if (m.toolCalls) {
      for (const call of parseToolCalls(m.toolCalls)) {
        // 子代理派发：有骨架就渲染成子代理卡片，不再重复显示工具卡
        const replayInstanceId = call.id ? toolCallToAgent?.get(call.id) : undefined
        if (replayInstanceId) {
          steps.push({ kind: 'agent', instanceId: replayInstanceId })
          continue
        }
        const result = call.id ? resultsByCallId.get(call.id) : undefined
        steps.push(buildToolStep(call, result))
      }
    }
  }

  return steps
}

/**
 * buildRunSteps 的流式孪生兄弟：把实时流状态拼成同一套步骤序列，
 * 让「进行中」与「已落库」两个视图渲染出完全一致的结构。叙事序不变
 * （思考 → 工具 → 思考 → 工具 → …），每个工具卡片紧贴它前面的那段推理。
 *
 * 放在这里而不是 StreamingMessage 里，是因为右栏检视器也要按同一套规则
 * 反查流式步骤 —— 选中项存的是序号，解析规则必须唯一。
 */
export function buildStreamingSteps(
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
      out.push({ kind: 'agent', instanceId: s.instanceId })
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
      // 取消不是故障：单独一档，卡片显示「已取消」而非红色错误。
      status: !outcome
        ? 'executing'
        : outcome.cancelled
          ? 'cancelled'
          : outcome.success
            ? 'success'
            : 'error',
      showStatus: Boolean(outcome),
      isStreaming: !outcome,
    })
  }

  return out
}

// ──────────────────────────────────────────────────────────────────────────
// Run grouping — 一条用户消息开启一个新回合
// ──────────────────────────────────────────────────────────────────────────

/** 流式回合没有已落库的消息 id，统一用这个键做标识。 */
export const LIVE_RUN_KEY = 'live'

/** 回合稳定键：取该回合首条消息 id；流式回合没有消息 id，由调用方给 'live'。 */
function runKeyOf(messages: Message[], fallback = LIVE_RUN_KEY): string {
  const first = messages[0]
  return first ? String(first.id) : fallback
}

/** 消息序列的分组结果：一条用户消息，或一整段助手执行回合。 */
export type RunGroup =
  | { kind: 'user'; message: Message }
  | { kind: 'run'; runKey: string; messages: Message[] }

/**
 * 把消息序列切成回合。消息列表与右栏检视器共用这一条分组规则 —— 两处各判一次
 * 「谁属于谁」迟早会分叉，而右栏要靠回合键反查步骤，判定必须完全一致。
 */
export function splitRuns(messages: Message[]): RunGroup[] {
  const groups: RunGroup[] = []
  let run: Message[] | null = null

  const flush = () => {
    if (run && run.length > 0) {
      groups.push({ kind: 'run', runKey: runKeyOf(run), messages: run })
      run = null
    }
  }

  for (const m of messages) {
    if (m.role === 'user') {
      flush()
      groups.push({ kind: 'user', message: m })
    } else if (m.role !== 'system') {
      // assistant / tool → 归入当前回合
      if (run === null) run = []
      run.push(m)
    }
  }

  flush()
  return groups
}

/**
 * TimelineStepData → 右栏检视器可渲染的步骤。
 * 点击时（快照）与右栏实时重解析时共用同一个归一化器，避免两条渲染路径。
 */
export function toInspectedStep(
  runKey: string,
  index: number,
  step: TimelineStepData
): InspectedStep {
  switch (step.kind) {
    case 'thinking':
      return { runKey, index, kind: 'thinking', content: step.content }
    case 'text':
      return { runKey, index, kind: 'text', content: step.content }
    case 'agent':
      return { runKey, index, kind: 'agent', agentInstanceId: step.instanceId }
    case 'tool':
      return {
        runKey,
        index,
        kind: 'tool',
        tool: {
          callId: step.call.id,
          name: step.call.name,
          argumentsText: step.call.argumentsText,
          result: step.result,
          status: step.status,
          isStreaming: step.isStreaming,
        },
      }
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Step body renderers
// ──────────────────────────────────────────────────────────────────────────

function ToolStepBody({
  step,
}: {
  step: Extract<TimelineStepData, { kind: 'tool' }>
}) {
  return (
    <ToolCallCard
      event={{
        type: 'tool_calls',
        toolName: step.call.name,
        arguments: step.call.argumentsText,
      }}
      status={step.status}
      result={step.result}
      showStatus={step.showStatus}
      isStreaming={step.isStreaming}
    />
  )
}

// ──────────────────────────────────────────────────────────────────────────
// StepTimeline — vertically ordered list of steps for one assistant message
// ──────────────────────────────────────────────────────────────────────────

export interface StepTimelineProps {
  steps: TimelineStepData[]
  /** When every step is part of a live agent turn. */
  isStreaming?: boolean
  /** 子代理节点扁平索引（键为实例 id，用于渲染 `agent` 步骤及内嵌嵌套）。 */
  agentMap?: Record<string, AgentRuntimeNode>
  /** 回合稳定键；提供后步骤节点可点击，把这一步上报给右栏检视器。 */
  runKey?: string
  /** 与 steps 平行的「步骤在完整序列中的序号」（折叠时 steps 只是子集）。 */
  stepIndices?: number[]
  /** 当前被检视的步骤序号；仅当选中项属于本回合时由父级传入。 */
  selectedIndex?: number | null
  /** 刚被「定位」命中的步骤序号；该步会短暂高亮（见 TimelineStep.highlighted）。 */
  highlightedIndex?: number | null
  /** 点击步骤节点：把这一步交给右栏检视器。 */
  onInspectStep?: (step: InspectedStep) => void
}

export const StepTimeline: FC<StepTimelineProps> = ({
  steps,
  isStreaming,
  agentMap,
  runKey,
  stepIndices,
  selectedIndex,
  highlightedIndex,
  onInspectStep,
}) => {
  if (steps.length === 0) return null

  return (
    <div className="flex flex-col">
      {steps.map((step, idx) => {
        // 新增步骤总是出现在序列末尾，所以「只有末位播落位动效」既覆盖了所有新步骤，
        // 又不会在回溯 / 切换会话导致整段重挂载时让每个步骤各播一次。React 会保留
        // 已存在节点的 DOM，末位角色被后一个步骤接管时也不会重播（类名不变、节点未重挂载）。
        const isLast = idx === steps.length - 1
        // 折叠时 steps 只是子集，序号必须回到完整序列，右栏才能反查到同一步。
        const stepIndex = stepIndices?.[idx] ?? idx
        const selectProps = {
          seqIndex: stepIndex,
          selected: selectedIndex != null && selectedIndex === stepIndex,
          highlighted: highlightedIndex != null && highlightedIndex === stepIndex,
          // 可寻址键：右栏产物卡片据此把正文滚到这一步。
          stepKey: runKey != null ? `${runKey}:${stepIndex}` : undefined,
          onSelect:
            runKey != null && onInspectStep
              ? () => onInspectStep(toInspectedStep(runKey, stepIndex, step))
              : undefined,
        }

        if (step.kind === 'thinking') {
          return (
            <TimelineStep
              key={`thinking-${idx}`}
              title="思考"
              collapsible
              isStreaming={step.isStreaming}
              className={isLast ? 'motion-step-in' : undefined}
              {...selectProps}
            >
              <ReasoningPanel content={step.content} isStreaming={step.isStreaming} />
            </TimelineStep>
          )
        }

        if (step.kind === 'tool') {
          return (
            <TimelineStep
              key={`tool-${idx}-${step.call.id ?? idx}`}
              isStreaming={step.isStreaming}
              className={isLast ? 'motion-step-in' : undefined}
              {...selectProps}
            >
              <ToolStepBody step={step} />
            </TimelineStep>
          )
        }

        if (step.kind === 'agent') {
          const node = agentMap?.[step.instanceId]
          // 节点尚未建立或已缺失时留空，避免渲染空白卡片
          if (!node) return null
          const running = node.status === 'running'
          return (
            <TimelineStep
              key={`agent-${step.instanceId}-${idx}`}
              isStreaming={running}
              className={isLast ? 'motion-step-in' : undefined}
              {...selectProps}
            >
              <AgentCard node={node} agentMap={agentMap ?? {}} />
            </TimelineStep>
          )
        }

        // kind === 'text'
        return (
          <TimelineStep
            key={`text-${idx}`}
            isStreaming={isStreaming && isLast}
            className={isLast ? 'motion-step-in' : undefined}
            {...selectProps}
          >
            {/* 「回答」图标行顶格（标题层），正文缩进一级（内容层，Python 式层级） */}
            <div className="mb-1 flex items-center gap-2 py-1">
              <Sparkles
                className={cn(
                  'h-3.5 w-3.5 shrink-0',
                  isStreaming && isLast ? 'text-foreground' : 'text-muted-foreground'
                )}
              />
              <span className="text-xs font-medium text-muted-foreground">
                {isStreaming && isLast ? '回答中…' : '回答'}
              </span>
            </div>
            <div className="pl-6">
              {/* 只有末尾那段正在生长的正文才算流式；据此决定是否暂缓代码高亮 */}
              <MarkdownRenderer content={step.content} streaming={isStreaming && isLast} />
            </div>
          </TimelineStep>
        )
      })}
    </div>
  )
}

export default StepTimeline