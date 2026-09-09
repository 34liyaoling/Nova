import { useState, type FC, type ReactNode } from 'react'
import { Brain, ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'

/**
 * A single node rendered along the vertical message timeline.
 * Renders a left rail (status dot + connector) and a content block.
 */
export interface TimelineStepProps {
  /** Zero-based step index in the message; used for [[n]]. */
  index: number
  /** Total number of steps; used to draw the connector only when not last. */
  total: number
  /** Icon shown in the node. */
  icon?: ReactNode
  /** Accent color class applied to the node dot. */
  tone?: 'default' | 'primary' | 'success' | 'error'
  /** Title shown on the step header. */
  title?: string
  /** Whether this step can be collapsed/expanded. */
  collapsible?: boolean
  /** Whether the step is currently streaming (pulse the node). */
  isStreaming?: boolean
  /** Step body content. */
  children?: ReactNode
}

const toneClasses: Record<NonNullable<TimelineStepProps['tone']>, string> = {
  default: 'bg-border text-muted-foreground',
  primary: 'bg-primary/10 text-primary',
  success: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  error: 'bg-red-500/10 text-red-600 dark:text-red-400',
}

function StepNode({
  icon,
  tone,
  isStreaming,
}: {
  icon?: ReactNode
  tone: NonNullable<TimelineStepProps['tone']>
  isStreaming?: boolean
}) {
  return (
    <div
      className={cn(
        'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-transparent',
        toneClasses[tone],
        isStreaming && 'animate-pulse'
      )}
    >
      <span className="[&>svg]:h-3.5 [&>svg]:w-3.5">{icon}</span>
    </div>
  )
}

export const TimelineStep: FC<TimelineStepProps> = ({
  index,
  total,
  icon,
  tone = 'default',
  title,
  collapsible = false,
  isStreaming = false,
  children,
}) => {
  const [open, setOpen] = useState(true)
  const isLast = index >= total - 1
  const showCollapse = collapsible && Boolean(title)

  return (
    <div className="flex gap-2.5">
      {/* ── Left rail: node + connector ─────────────────────────────── */}
      <div className="flex shrink-0 flex-col items-center">
        <StepNode icon={icon} tone={tone} isStreaming={isStreaming} />
        {!isLast ? (
          <div className="w-px flex-1 bg-border" aria-hidden />
        ) : null}
      </div>

      {/* ── Content block ───────────────────────────────────────────── */}
      <div className="min-w-0 flex-1 pb-4">
        {title ? (
          <div className="mb-1 flex items-center gap-1">
            <span className="text-sm font-medium text-foreground">{title}</span>
            {showCollapse ? (
              <button
                type="button"
                onClick={() => setOpen((o) => !o)}
                className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                aria-label={open ? '收起' : '展开'}
              >
                <ChevronRight
                  className={cn(
                    'h-3.5 w-3.5 transition-transform',
                    open ? 'rotate-90' : 'rotate-0'
                  )}
                />
              </button>
            ) : null}
          </div>
        ) : null}

        {(!collapsible || open) ? (
          <div>{children}</div>
        ) : null}
      </div>
    </div>
  )
}

export default TimelineStep