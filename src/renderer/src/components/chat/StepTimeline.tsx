import { type FC } from 'react'
import {
  Brain,
  Bot,
  MessageSquare,
  FileText,
  FileCode,
  Terminal,
  Folder,
} from 'lucide-react'
import { parseToolCalls, type ParsedToolCall } from '@/utils/toolCalls'
import type { Message } from '@shared/types'
import type { AgentRuntimeNode } from '@/stores/chatStore'
import MarkdownRenderer from './MarkdownRenderer'
import { ReasoningPanel } from './ReasoningPanel'
import { ToolCallCard, type ToolCallStatus } from '../tools/ToolCallCard'
import { TimelineStep } from './TimelineStep'
import { AgentCard } from './AgentCard'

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
  | { kind: 'agent'; path: string }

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
 */
export function buildRunSteps(messages: Message[]): TimelineStepData[] {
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

    if (m.toolCalls) {
      for (const call of parseToolCalls(m.toolCalls)) {
        const result = call.id ? resultsByCallId.get(call.id) : undefined
        steps.push(buildToolStep(call, result))
      }
    }

    if (m.content && m.content.trim()) {
      steps.push({ kind: 'text', content: m.content })
    }
  }

  return steps
}

// ──────────────────────────────────────────────────────────────────────────
// Step body renderers
// ──────────────────────────────────────────────────────────────────────────

const TOOL_ICON_MAP: Record<string, typeof Terminal> = {
  read_file: FileText,
  write_file: FileCode,
  edit_file: FileCode,
  run_command: Terminal,
  list_directory: Folder,
  delete_file: FileCode,
  search_files: FileText,
  create_file: FileCode,
}

function getToolIcon(name: string) {
  return TOOL_ICON_MAP[name] ?? FileText
}

function ToolStepBody({
  step,
}: {
  step: Extract<TimelineStepData, { kind: 'tool' }>
}) {
  const Icon = getToolIcon(step.call.name)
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
  /** 子代理节点扁平索引（用于渲染 `agent` 步骤及内嵌嵌套）。 */
  agentMap?: Record<string, AgentRuntimeNode>
}

export const StepTimeline: FC<StepTimelineProps> = ({
  steps,
  isStreaming,
  agentMap,
}) => {
  if (steps.length === 0) return null

  return (
    <div className="flex flex-col">
      {steps.map((step, idx) => {
        const isLast = idx === steps.length - 1

        if (step.kind === 'thinking') {
          return (
            <TimelineStep
              key={`thinking-${idx}`}
              index={idx}
              total={steps.length}
              icon={<Brain className="h-3.5 w-3.5" />}
              tone="primary"
              isStreaming={step.isStreaming}
              title="思考"
              collapsible
            >
              <ReasoningPanel content={step.content} isStreaming={step.isStreaming} />
            </TimelineStep>
          )
        }

        if (step.kind === 'tool') {
          return (
            <TimelineStep
              key={`tool-${idx}-${step.call.id ?? idx}`}
              index={idx}
              total={steps.length}
              icon={<IcGlyph Icon={getToolIcon(step.call.name)} />}
              tone={
                step.showStatus && step.status === 'error'
                  ? 'error'
                  : step.showStatus && step.status === 'success'
                    ? 'success'
                    : 'default'
              }
              isStreaming={step.isStreaming}
            >
              <ToolStepBody step={step} />
            </TimelineStep>
          )
        }

        if (step.kind === 'agent') {
          const node = agentMap?.[step.path]
          // 节点尚未建立或已缺失时留空，避免渲染空白卡片
          if (!node) return null
          const running = node.status === 'running'
          return (
            <TimelineStep
              key={`agent-${step.path}-${idx}`}
              index={idx}
              total={steps.length}
              icon={<Bot className="h-3.5 w-3.5" />}
              tone="primary"
              isStreaming={running}
            >
              <AgentCard node={node} agentMap={agentMap ?? {}} />
            </TimelineStep>
          )
        }

        // kind === 'text'
        return (
          <TimelineStep
            key={`text-${idx}`}
            index={idx}
            total={steps.length}
            icon={<MessageSquare className="h-3.5 w-3.5" />}
            tone="default"
            isStreaming={isStreaming && isLast}
          >
            <MarkdownRenderer content={step.content} />
          </TimelineStep>
        )
      })}
    </div>
  )
}

// Pass-through glyph wrapper for lucide tool icons.
function IcGlyph({ Icon }: { Icon: typeof Terminal }) {
  return <Icon className="h-3.5 w-3.5" />
}

export default StepTimeline