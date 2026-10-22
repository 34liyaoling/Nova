import { type ReactNode, useState } from 'react'
import { cn } from '@/utils/cn'

const positionClasses = {
  top: 'bottom-full left-1/2 -translate-x-1/2 mb-2',
  bottom: 'top-full left-1/2 -translate-x-1/2 mt-2',
  left: 'right-full top-1/2 -translate-y-1/2 mr-2',
  right: 'left-full top-1/2 -translate-y-1/2 ml-2'
}

/**
 * 水平对齐（只对 top / bottom 位置生效）。
 *
 * 默认 center 以锚点居中：短文案没问题，但长文案（如消息底部的用量明细）在锚点
 * 靠左时会向左溢出窗口被裁掉开头。此时传 `align="start"`，让气泡左缘贴住锚点、
 * 向右展开；再配合 className 限制最大宽度，小窗口下也能完整显示。
 */
const alignClasses = {
  start: 'left-0 translate-x-0',
  center: '',
  end: 'right-0 left-auto translate-x-0'
}

export interface TooltipProps {
  content: string
  children: ReactNode
  position?: keyof typeof positionClasses
  /** 水平对齐方式，默认 center（仅对 top / bottom 位置有效）。 */
  align?: keyof typeof alignClasses
  className?: string
}

export function Tooltip({
  content,
  children,
  position = 'top',
  align = 'center',
  className
}: TooltipProps) {
  const [visible, setVisible] = useState(false)
  // 左右位置由 position 自身完成定位，不再叠加水平对齐
  const appliesAlign = position === 'top' || position === 'bottom'

  return (
    <div
      className="relative inline-flex"
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
      onFocus={() => setVisible(true)}
      onBlur={() => setVisible(false)}
    >
      {children}
      <div
        role="tooltip"
        className={cn(
          'pointer-events-none absolute z-50 whitespace-nowrap rounded-md bg-foreground px-2 py-1 text-xs text-background',
          'transition-all duration-200',
          visible ? 'opacity-100' : 'opacity-0',
          positionClasses[position],
          appliesAlign && alignClasses[align],
          className
        )}
      >
        {content}
      </div>
    </div>
  )
}
