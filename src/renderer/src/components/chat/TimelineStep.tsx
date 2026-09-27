import { useState, type FC, type ReactNode } from 'react'
import { Brain, ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'
import { Collapse } from '@/components/ui'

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
  /** 点击左栏节点：把这一步交给右栏检视器。 */
  onSelect?: () => void
  /** 该步正被右栏检视（节点描边高亮）。 */
  selected?: boolean
  /** 追加到根节点的类名；用于让调用方控制落位动效等 */
  className?: string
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
  onSelect,
  selected,
}: {
  icon?: ReactNode
  tone: NonNullable<TimelineStepProps['tone']>
  isStreaming?: boolean
  onSelect?: () => void
  selected?: boolean
}) {
  const node = (
    <div
      className={cn(
        'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-transparent',
        'transition-colors duration-base ease-standard',
        toneClasses[tone],
        isStreaming && 'animate-pulse'
      )}
    >
      <span className="[&>svg]:h-3.5 [&>svg]:w-3.5">{icon}</span>
    </div>
  )

  // 节点本身就是「这一步」的标记，所以它才是检视入口 —— 步骤正文里全是可点的
  // 折叠按钮与链接，把整块包成按钮会互相打架。
  if (!onSelect) return node

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      aria-label="在右栏查看这一步"
      title="在右栏查看这一步"
      className={cn(
        'rounded-full transition-shadow duration-fast ease-standard hover:ring-2 hover:ring-primary/30',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60',
        selected && 'ring-2 ring-primary/50'
      )}
    >
      {node}
    </button>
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
  onSelect,
  selected = false,
  className,
  children,
}) => {
  const [open, setOpen] = useState(true)
  const isLast = index >= total - 1
  const showCollapse = collapsible && Boolean(title)

  return (
    <div className={cn('flex gap-2.5', className)}>
      {/* ── Left rail: node + connector ─────────────────────────────── */}
      <div className="flex shrink-0 flex-col items-center">
        <StepNode
          icon={icon}
          tone={tone}
          isStreaming={isStreaming}
          onSelect={onSelect}
          selected={selected}
        />
        {!isLast ? (
          <div
            className={cn('w-px flex-1', selected ? 'bg-primary/40' : 'bg-border')}
            aria-hidden
          />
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
                className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground"
                aria-label={open ? '收起' : '展开'}
              >
                <ChevronRight
                  className={cn(
                    'h-3.5 w-3.5 transition-transform duration-fast ease-standard',
                    open ? 'rotate-90' : 'rotate-0'
                  )}
                />
              </button>
            ) : null}
          </div>
        ) : null}

        {collapsible ? (
          <Collapse open={open}>{children}</Collapse>
        ) : (
          <div>{children}</div>
        )}
      </div>
    </div>
  )
}

export default TimelineStep