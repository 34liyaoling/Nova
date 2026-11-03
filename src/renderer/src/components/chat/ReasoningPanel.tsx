import { useEffect, useRef, useState, type FC } from 'react'
import { Brain, ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'
import { Collapse } from '@/components/ui'

export interface ReasoningPanelProps {
  /** The accumulated reasoning / thinking text. */
  content: string
  /** When true, the panel shows a subtle pulse animation. */
  isStreaming?: boolean
}

/** 思考内容超过可视高度后启用的滚动区上限：留在视口内，底部入口才跟得住。 */
const CONTENT_MAX_HEIGHT = '60vh'

/**
 * Collapsible panel that renders the model's chain-of-thought reasoning.
 *
 * - Collapsed by default.
 * - When there is content but the panel is collapsed, a small glowing dot
 *   signals that reasoning is available to inspect.
 * - While streaming, the Brain icon pulses.
 * - 内容真的溢出（出现滚动）时，内容区底部吸附一条「收起」入口，省去滑回顶部。
 */
export const ReasoningPanel: FC<ReasoningPanelProps> = ({ content, isStreaming }) => {
  const [collapsed, setCollapsed] = useState(true)
  const [overflowing, setOverflowing] = useState(false)
  const headerRef = useRef<HTMLButtonElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLPreElement | null>(null)

  const hasContent = content.trim().length > 0

  const toggleCollapse = () => setCollapsed((c) => !c)

  /** 底部收起：与顶部同一个状态、同一个动作；收起后滚回摘要行，避免停在空白处。 */
  const collapseFromBottom = (): void => {
    setCollapsed(true)
    headerRef.current?.scrollIntoView({ block: 'nearest' })
  }

  // 真实测量溢出：只有内容区真能滚动（scrollHeight > clientHeight）才挂底部入口。
  // 用 ResizeObserver 跟内容高度（流式追加 / 窗口缩放都会变），不用字符数猜。
  useEffect(() => {
    const box = scrollRef.current
    if (!box || collapsed) {
      setOverflowing(false)
      return
    }
    const measure = (): void => {
      // 只认「真的能滚」：内容恰好放下时 scrollHeight == clientHeight，不会多出横条；
      // 也不能留容差，否则内容溢出 1px 时反而漏挂入口。高度上限只由 CSS 决定，
      // 这里不写任何与 60vh 相关的数字，改上限不影响判定。
      setOverflowing(box.scrollHeight > box.clientHeight)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    if (contentRef.current) ro.observe(contentRef.current)
    window.addEventListener('resize', measure)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [collapsed])

  return (
    <div className="my-1 pl-6">
      <button
        ref={headerRef}
        type="button"
        onClick={toggleCollapse}
        aria-expanded={!collapsed}
        aria-label={collapsed ? '展开思考过程' : '收起思考过程'}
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

      <Collapse open={!collapsed}>
        <div
          ref={scrollRef}
          style={{ maxHeight: CONTENT_MAX_HEIGHT }}
          className="overflow-y-auto overscroll-contain rounded-md bg-surface-sunken"
        >
          {/* 底部留出一行高度，吸附的收起条不会压住最后一行文字 */}
          <pre
            ref={contentRef}
            className="whitespace-pre-wrap break-words px-3 pb-8 pt-2 text-[13px] italic leading-relaxed text-muted-foreground"
          >
            {content}
          </pre>
          {overflowing ? (
            <div className="sticky bottom-0 flex justify-end border-t border-border bg-surface-sunken px-2 py-0.5">
              <button
                type="button"
                onClick={collapseFromBottom}
                aria-expanded={!collapsed}
                title="收起思考过程"
                className="rounded px-2 py-0.5 text-[11px] text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                收起
              </button>
            </div>
          ) : null}
        </div>
      </Collapse>
    </div>
  )
}

export default ReasoningPanel
