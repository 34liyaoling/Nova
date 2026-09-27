import { useEffect, useRef, type ReactNode } from 'react'
import { cn } from '@/utils/cn'

export interface CollapseProps {
  /** 展开状态（受控）。 */
  open: boolean
  /** 折叠内容。会被放进 .motion-collapse 的直接子元素里。 */
  children: ReactNode
  /** 追加到外层容器的类名。 */
  className?: string
}

/**
 * 折叠原语：靠 .motion-collapse 的 grid-template-rows 0fr → 1fr 动画到内容的真实
 * 高度，因此既不会被 max-height 猜错而裁断，也不会像条件渲染那样把动画一起干掉。
 *
 * 折叠态下内容仍留在 DOM 里（动画需要它存在），所以给它加 inert：一次性挡掉键盘
 * Tab 聚焦、选中复制与屏幕阅读器读到 —— 单靠 opacity: 0 这三样都挡不住。
 * Chromium 102+ 支持 inert（Electron 33 = Chromium 130，安全）。
 *
 * children 必须落在 .motion-collapse 的直接子元素内：那一层才带 overflow: hidden 与
 * min-height: 0，是真正被裁切、被撑开的一格。
 */
export function Collapse({ open, children, className }: CollapseProps): JSX.Element {
  const innerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    innerRef.current?.toggleAttribute('inert', !open)
  }, [open])

  return (
    <div className={cn('motion-collapse', className)} data-open={open ? 'true' : 'false'}>
      <div ref={innerRef}>{children}</div>
    </div>
  )
}