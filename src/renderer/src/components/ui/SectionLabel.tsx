import type { ReactNode } from 'react'
import { cn } from '@/utils/cn'

export interface SectionLabelProps {
  children: ReactNode
  className?: string
}

/**
 * 区块小标题 —— 界面层级里最低的「标签」层。
 *
 * 和内容的区分靠三件事叠加，而不是只加字重：只加深字重的话，标题会和正文里的
 * 强调文本（medium/semibold）糊成同一层，这正是改造前侧栏区块标题与正文标题
 * 分不开的原因。
 *   1. 降到 11px —— 正文最小 12px，标题反而更小，一眼就是标签而不是内容
 *   2. 加字距（CJK 下即「疏排」），横向呼吸感把它推离正文
 *   3. 只用 muted 前景色，永不与内容争亮度
 *
 * 面板级标题（如右栏「产物汇总」）不走这里，它们是 display 级（16px 思源宋体）。
 */
export function SectionLabel({ children, className }: SectionLabelProps) {
  return (
    <span
      className={cn(
        'text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground',
        className
      )}
    >
      {children}
    </span>
  )
}
