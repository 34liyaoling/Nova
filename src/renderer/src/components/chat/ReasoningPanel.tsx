import { useState, type FC } from 'react'
import { Brain, ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'
import { Collapse } from '@/components/ui'

export interface ReasoningPanelProps {
  /** The accumulated reasoning / thinking text. */
  content: string
  /** When true, the panel shows a subtle pulse animation. */
  isStreaming?: boolean
}

/**
 * Collapsible panel that renders the model's chain-of-thought reasoning.
 *
 * - Collapsed by default.
 * - When there is content but the panel is collapsed, a small glowing dot
 *   signals that reasoning is available to inspect.
 * - While streaming, the Brain icon pulses.
 */
export const ReasoningPanel: FC<ReasoningPanelProps> = ({ content, isStreaming }) => {
  const [collapsed, setCollapsed] = useState(true)

  const hasContent = content.trim().length > 0

  const toggleCollapse = () => setCollapsed((c) => !c)

  return (
    <div className="my-1">
      <button
        type="button"
        onClick={toggleCollapse}
        className={cn(
          'flex w-full items-center gap-2 py-1 text-left transition-colors duration-fast ease-standard hover:opacity-80'
        )}
      >
        <Brain
          className={cn(
            'h-3.5 w-3.5 shrink-0',
            isStreaming ? 'text-foreground' : 'text-muted-foreground'
          )}
        />
        <span className="text-xs font-medium text-muted-foreground">
          {isStreaming ? '思考中…' : '思考过程'}
        </span>

        {/* When collapsed with content, a small indicator signals depth. */}
        {collapsed && hasContent && !isStreaming ? (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/50" />
        ) : null}

        <ChevronRight
          className={cn(
            'ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-fast ease-standard',
            collapsed ? 'rotate-0' : 'rotate-90'
          )}
        />
      </button>

      <Collapse open={!collapsed} className="pl-6">
        <pre className="whitespace-pre-wrap break-words rounded-md bg-surface-sunken px-3 py-2 text-[13px] italic leading-relaxed text-muted-foreground">
          {content}
        </pre>
      </Collapse>
    </div>
  )
}

export default ReasoningPanel
