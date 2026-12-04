import type { FC, ReactNode } from 'react'
import { Bot, Brain, ChevronLeft, FileCode, ListChecks, MessageSquare } from 'lucide-react'
import { cn } from '@/utils/cn'
import type { AgentRuntimeNode, InspectedStepData, InspectedToolInfo } from '@/stores/chatStore'
import {
  toolActionIcon,
  IconStatusError,
  IconStatusSuccess
} from '@/components/icons/NovaIcons'
import { getToolLabel, STATUS_DOT, STATUS_VERB } from '@/components/tools/ToolCallCard'
import { formatToolArguments } from '@/components/tools/toolArgs'
import { Spinner } from '@/components/ui'
import { AgentCard } from '@/components/chat/AgentCard'
import MarkdownRenderer from '@/components/chat/MarkdownRenderer'
import { COMMAND_DENIED_PREFIX } from '@shared/types'

/**
 * 右栏「放大镜」的展示件：工具参数/结果、步骤正文、状态点。
 *
 * <p>从 `PreviewPane.tsx`（原 665 行）拆出。这一整段只吃「一个被选中的步骤」，
 * 不认识右栏宽度、折叠态、Tab 归属 —— 那些是 Pane 自己的状态。混在一起时，
 * 想改一个空值的显示方式要先读完整块 430 行的面板编排。</p>
 */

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

export { NoData, Section, ToolInspector, InspectorBody, StepIcon, STEP_TITLE }
