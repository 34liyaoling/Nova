import { useMemo } from 'react'
import { Check, Circle } from 'lucide-react'
import { Avatar, Badge, Spinner } from '@/components/ui'
import { cn } from '@/utils/cn'
import type { SSEEvent } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────────

export interface MultiAgentViewProps {
  /** Multi-agent SSE events (plan, role_start, message, done) */
  events: SSEEvent[]
  className?: string
}

type AgentStatus = 'waiting' | 'running' | 'done'

interface AgentState {
  name: string
  avatar: string
  status: AgentStatus
  messages: string[]
}

// ──────────────────────────────────────────────────────────────────────────
// Event processing hook
//
// Derives the agent plan, per-agent status, messages, and final summary
// from the raw SSE events.
// ──────────────────────────────────────────────────────────────────────────

function useMultiAgentState(events: SSEEvent[]) {
  return useMemo(() => {
    let plan: string[] = []
    let summary: string | undefined
    const agentMap = new Map<string, AgentState>()
    const agentOrder: string[] = []
    let currentRunningAgent: string | null = null

    for (const evt of events) {
      switch (evt.type) {
        case 'multi_agent_plan': {
          if (evt.plan && Array.isArray(evt.plan)) {
            plan = evt.plan
            // Initialize agents from the plan
            for (const name of plan) {
              if (!agentMap.has(name)) {
                agentMap.set(name, {
                  name,
                  avatar: '',
                  status: 'waiting',
                  messages: []
                })
                agentOrder.push(name)
              }
            }
          }
          break
        }

        case 'agent_role_start': {
          const agentName = evt.personaName ?? ''
          if (!agentName) break

          // Mark the previously running agent as done
          if (currentRunningAgent && currentRunningAgent !== agentName) {
            const prev = agentMap.get(currentRunningAgent)
            if (prev && prev.status === 'running') {
              prev.status = 'done'
            }
          }

          // Initialize if not yet seen (e.g. plan wasn't sent)
          if (!agentMap.has(agentName)) {
            agentMap.set(agentName, {
              name: agentName,
              avatar: evt.personaAvatar ?? '',
              status: 'running',
              messages: []
            })
            agentOrder.push(agentName)
          } else {
            const agent = agentMap.get(agentName)!
            agent.status = 'running'
            if (evt.personaAvatar && !agent.avatar) {
              agent.avatar = evt.personaAvatar
            }
          }

          currentRunningAgent = agentName
          break
        }

        case 'agent_message': {
          const agentName = evt.personaName ?? ''
          if (!agentName) break

          // Initialize if not yet seen
          if (!agentMap.has(agentName)) {
            agentMap.set(agentName, {
              name: agentName,
              avatar: evt.personaAvatar ?? '',
              status: 'running',
              messages: []
            })
            agentOrder.push(agentName)
          }

          const agent = agentMap.get(agentName)!
          if (evt.content) {
            agent.messages.push(evt.content)
          }
          break
        }

        case 'multi_agent_done': {
          // Mark all running agents as done
          for (const agent of agentMap.values()) {
            if (agent.status === 'running') {
              agent.status = 'done'
            }
          }
          currentRunningAgent = null

          if (evt.summary) {
            summary = evt.summary
          } else if (evt.content) {
            summary = evt.content
          }
          break
        }

        default:
          break
      }
    }

    const agents = agentOrder.map((name) => agentMap.get(name)!)
    const isDone = summary !== undefined
    const hasPlan = plan.length > 0 || agents.length > 0

    return { agents, plan, summary, isDone, hasPlan }
  }, [events])
}

// ──────────────────────────────────────────────────────────────────────────
// Status indicator
// ──────────────────────────────────────────────────────────────────────────

function StatusDot({ status }: { status: AgentStatus }) {
  switch (status) {
    case 'waiting':
      return (
        <Circle className="h-4 w-4 text-muted-foreground/50" />
      )
    case 'running':
      return (
        <span className="flex items-center gap-1 text-yellow-500 dark:text-yellow-400">
          <Spinner size="sm" />
        </span>
      )
    case 'done':
      return (
        <Check className="h-4 w-4 text-green-600 dark:text-green-400" />
      )
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Single agent row in the timeline
// ──────────────────────────────────────────────────────────────────────────

function AgentTimelineEntry({ agent }: { agent: AgentState }) {
  const isRunning = agent.status === 'running'
  const avatarFallback = agent.avatar || agent.name.slice(0, 2)

  return (
    <div className="flex gap-3">
      {/* Vertical timeline connector */}
      <div className="flex flex-col items-center">
        <div
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center',
            isRunning && 'glow-pulse'
          )}
        >
          <Avatar
            fallback={avatarFallback}
            src={undefined}
            size="sm"
            className={cn(
              isRunning && 'ring-2 ring-accent ring-offset-2 ring-offset-background'
            )}
          />
        </div>
      </div>

      {/* Agent content */}
      <div className="min-w-0 flex-1 pb-1">
        <div className="mb-1 flex items-center gap-2">
          <span className="text-sm font-semibold text-foreground">
            {agent.name}
          </span>
          <StatusDot status={agent.status} />
          {isRunning && (
            <Badge variant="warning" className="ml-auto">
              执行中
            </Badge>
          )}
          {agent.status === 'done' && (
            <Badge variant="success" className="ml-auto">
              完成
            </Badge>
          )}
        </div>

        {/* Messages */}
        {agent.messages.length > 0 && (
          <div className="space-y-1.5">
            {agent.messages.map((msg, idx) => (
              <p
                key={idx}
                className="rounded-md bg-muted/50 px-3 py-1.5 text-xs leading-relaxed text-foreground"
              >
                {msg}
              </p>
            ))}
          </div>
        )}

        {agent.messages.length === 0 && agent.status === 'waiting' && (
          <p className="text-xs text-muted-foreground">等待执行...</p>
        )}
      </div>
    </div>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// Main component
// ──────────────────────────────────────────────────────────────────────────

export function MultiAgentView({ events, className }: MultiAgentViewProps) {
  const { agents, plan, summary, isDone, hasPlan } = useMultiAgentState(events)

  if (!hasPlan) return null

  return (
    <div
      className={cn(
        'rounded-lg border border-border bg-card p-4',
        className
      )}
    >
      {/* ── Header: plan overview ── */}
      <div className="mb-4 flex items-center gap-2">
        <span className="text-sm font-semibold text-foreground">
          多智能体协作
        </span>
        {plan.length > 0 && (
          <Badge variant="default">{plan.length} 个智能体</Badge>
        )}
        {isDone ? (
          <Badge variant="success" className="ml-auto">
            已完成
          </Badge>
        ) : (
          <Badge variant="warning" className="ml-auto">
            进行中
          </Badge>
        )}
      </div>

      {/* ── Agent avatars summary row ── */}
      {plan.length > 0 && (
        <div className="mb-4 flex items-center gap-2">
          {agents.map((agent) => {
            const fallback = agent.avatar || agent.name.slice(0, 2)
            return (
              <div
                key={agent.name}
                className={cn(
                  'flex items-center gap-1.5 rounded-full bg-muted/50 px-2 py-1',
                  agent.status === 'running' && 'ring-1 ring-accent'
                )}
              >
                <Avatar fallback={fallback} size="sm" className="h-5 w-5 text-[10px]" />
                <span className="text-xs text-muted-foreground">
                  {agent.name}
                </span>
                <StatusDot status={agent.status} />
              </div>
            )
          })}
        </div>
      )}

      {/* ── Timeline ── */}
      <div className="relative space-y-4 pl-1">
        {/* Vertical line */}
        <div className="absolute bottom-2 left-[22px] top-2 w-px bg-border" />

        {agents.map((agent) => (
          <AgentTimelineEntry key={agent.name} agent={agent} />
        ))}
      </div>

      {/* ── Summary ── */}
      {summary && (
        <div className="mt-4 rounded-lg border border-accent/30 bg-accent/5 p-3">
          <div className="mb-1.5 flex items-center gap-2">
            <Check className="h-4 w-4 text-green-600 dark:text-green-400" />
            <span className="text-sm font-semibold text-foreground">
              协作总结
            </span>
          </div>
          <p className="text-sm leading-relaxed text-foreground whitespace-pre-wrap">
            {summary}
          </p>
        </div>
      )}
    </div>
  )
}
