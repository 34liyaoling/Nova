import { useState, type FC, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'
import { Collapse } from '@/components/ui'

/**
 * A single node rendered along the vertical message timeline.
 *
 * ── 为什么不是「圆形节点 + 竖向连接线」────────────────────────────────────
 * 那是同类产品（含 Trae）通用的时间线范式：每一步画一个圆形图标节点，再用一条
 * 竖线把它们串起来。这里改成**编辑式版面** —— 左侧固定宽度的等宽两位序号
 * （01/02…），右侧内容块以发丝线（border-l）形成连续脊线。序号既是这一步的编号，
 * 也是右栏检视器的入口，与空态页的 01–04 卡片序号同族，不再堆一排彩色圆点。
 */
export interface TimelineStepProps {
  /**
   * 步骤在**完整序列**中的序号（0 基，渲染为两位等宽数字 01/02…）。
   *
   * 折叠时 steps 只是子集，序号仍必须取完整序号 —— 它同时是右栏检视器按
   * `runKey + index` 反查同一步的键；若按子集位置渲染，折叠后序号会整体前移，
   * 右栏就会检视到另一步。
   */
  seqIndex: number
  /**
   * 该步的可寻址键（`${runKey}:${seqIndex}`），渲染为 `data-step-key`。
   * 右栏产物汇总的卡片据此在正文里找到这一步并滚过去。
   */
  stepKey?: string
  /** 该步刚被「定位」命中：短暂描一圈主色，作为「找到了」的反馈。 */
  highlighted?: boolean
  /** 折叠区块标题（如「思考」）。 */
  title?: string
  /** 是否可折叠（配合 title 使用）。 */
  collapsible?: boolean
  /** 该步仍在进行：序号脉冲，传达「还在动」。 */
  isStreaming?: boolean
  /** 点击序号：把这一步交给右栏检视器。 */
  onSelect?: () => void
  /** 该步正被右栏检视：序号与脊线转主色。 */
  selected?: boolean
  /** 追加到根节点的类名；用于让调用方控制落位动效等 */
  className?: string
  /** Step body content. */
  children?: ReactNode
}

export const TimelineStep: FC<TimelineStepProps> = ({
  title,
  collapsible = false,
  className,
  stepKey,
  highlighted = false,
  children,
}) => {
  const [open, setOpen] = useState(true)
  const showCollapse = collapsible && Boolean(title)

  return (
    <div
      data-step-key={stepKey}
      className={cn(
        // -mx-2 px-2 是净零的：给高亮描边留出 8px 呼吸位，不改变文字左边界。
        'min-w-0 -mx-2 rounded-lg px-2',
        highlighted && 'bg-primary/5 ring-2 ring-primary/40',
        className
      )}
    >
      <div className="pb-4">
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
