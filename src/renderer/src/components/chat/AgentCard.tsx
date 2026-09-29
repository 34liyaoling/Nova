import { type FC } from 'react'
import { Bot, Brain, Loader2 } from 'lucide-react'
import { IconStatusSuccess, IconStatusError, IconToolGeneric } from '@/components/icons/NovaIcons'
import { cn } from '@/utils/cn'
import type { AgentRuntimeNode, AgentViewStep } from '@/stores/chatStore'
import MarkdownRenderer from './MarkdownRenderer'
import { ReasoningPanel } from './ReasoningPanel'

/**
 * 单个子代理执行卡片：显示角色身份 + 内部的思考 / 工具结果 / 正文，
 * 并通过 agentMap 递归渲染内嵌的子代理（嵌套执行树）。
 *
 * 不占用外层时间线的左侧竖线，以内嵌卡片形式插在主管叙事序中。
 */
export interface AgentCardProps {
  node: AgentRuntimeNode
  /** 全部子代理节点的扁平索引（键为实例 id），用于解析内嵌子代理。 */
  agentMap: Record<string, AgentRuntimeNode>
}

const STATUS_META = {
  queued: { label: '排队中', cls: 'text-muted-foreground', dot: 'bg-muted-foreground/50' },
  running: { label: '执行中', cls: 'text-primary', dot: 'animate-pulse bg-primary' },
  done: { label: '完成', cls: 'text-emerald-600 dark:text-emerald-400', dot: 'bg-emerald-500' },
  error: { label: '出错', cls: 'text-red-500', dot: 'bg-red-500' },
} as const

/** 渲染单个子代理内部的一条执行记录。 */
function AgentStepRow({
  step,
  agentMap,
  isStreaming,
}: {
  step: AgentViewStep
  agentMap: Record<string, AgentRuntimeNode>
  /** 该步骤此刻是否仍在进行（子代理运行中且它是最后一步）。 */
  isStreaming?: boolean
}) {
  if (step.kind === 'thinking') {
    return (
      <div className="flex gap-2">
        <span className="mt-1.5 shrink-0 rounded-full bg-primary/10 p-1 text-primary">
          {isStreaming ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Brain className="h-3 w-3" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">思考</span>
          <ReasoningPanel content={step.content} isStreaming={isStreaming} />
        </div>
      </div>
    )
  }

  if (step.kind === 'tool') {
    return (
      <div className="flex gap-2">
        <span
          className={cn(
            'mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full',
            'transition-colors duration-base ease-standard',
            step.success
              ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
              : 'bg-red-500/10 text-red-600 dark:text-red-400'
          )}
        >
          {step.success ? (
            <IconStatusSuccess className="h-3 w-3" />
          ) : (
            <IconStatusError className="h-3 w-3" />
          )}
        </span>
        <div className="min-w-0 flex-1 pb-2">
          <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <IconToolGeneric className="h-3 w-3 text-muted-foreground" />
            {step.name}
          </span>
          {step.summary ? (
            <div className="mt-0.5 text-xs text-muted-foreground">{step.summary}</div>
          ) : null}
        </div>
      </div>
    )
  }

  if (step.kind === 'agent') {
    const nested = agentMap[step.instanceId]
    // 内嵌子代理节点可能尚在创建中或已缺失 —— 已就绪才渲染，避免空白
    if (!nested) return null
    return (
      <div className="motion-step-in pl-1.5">
        <AgentCard node={nested} agentMap={agentMap} />
      </div>
    )
  }

  // kind === 'text'
  if (!step.content.trim()) return null
  return (
    <div className="text-sm text-foreground">
      <MarkdownRenderer content={step.content} />
    </div>
  )
}

function Avatar({ node }: { node: AgentRuntimeNode }) {
  // agentAvatar 可能是 emoji 或远程图片地址；其余用 Bot 图标兜底
  const avatar = node.agentAvatar?.trim()
  if (avatar && /^(https?:|\/)/.test(avatar)) {
    return (
      <img
        src={avatar}
        alt={node.agentName}
        className="h-6 w-6 rounded-full object-cover"
      />
    )
  }
  return (
    <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
      {avatar && !/^(https?:|\/)/.test(avatar) ? (
        <span className="text-xs leading-none">{avatar}</span>
      ) : (
        <Bot className="h-3.5 w-3.5" />
      )}
    </div>
  )
}

export const AgentCard: FC<AgentCardProps> = ({ node, agentMap }) => {
  const status = STATUS_META[node.status] ?? STATUS_META.done
  const hasSteps = node.steps.length > 0

  return (
    <div className="mb-2 rounded-xl border border-border bg-card shadow-elevation-1">
      {/* ── 卡片头部：身份 + 状态 ─────────────────────────────────────── */}
      <div className="flex items-center gap-2 px-3 py-2">
        <Avatar node={node} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {node.agentName}
        </span>
        <span
          className={cn(
            'flex items-center gap-1.5 text-xs',
            'transition-colors duration-base ease-standard',
            status.cls
          )}
        >
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              'transition-colors duration-base ease-standard',
              status.dot
            )}
          />
          {status.label}
        </span>
      </div>

      {/* ── 分隔线 + 内部步进 ────────────────────────────────────────── */}
      {hasSteps ? (
        <>
          <div className="mx-3 border-t border-border/60" />
          <div className="flex flex-col gap-2 px-4 py-2.5">
            {node.steps.map((step, idx) => (
              <AgentStepRow
                key={idx}
                step={step}
                agentMap={agentMap}
                isStreaming={node.status === 'running' && idx === node.steps.length - 1}
              />
            ))}
          </div>
        </>
      ) : null}
    </div>
  )
}

export default AgentCard