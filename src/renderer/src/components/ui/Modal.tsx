import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { cn } from '@/utils/cn'

const sizeClasses = {
  sm: 'max-w-sm',
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-3xl',
  '2xl': 'max-w-4xl',
  '3xl': 'max-w-5xl'
}

/** 退场兜底时长：不把卸载绑死在动画时长上（减少动效偏好下动画只有 0.01ms，
 *  但更多是防止某环境下 animationend 不触发而留下一个吃点击的遮罩）。 */
const EXIT_TIMEOUT = 240

/**
 * 可聚焦元素选择器（焦点陷阱用）。
 *
 * <p>不含 `[disabled]` 与 `tabindex="-1"`：它们本来就进不了 Tab 序列，
 * 算进来会让「最后一个元素」判断出错，Tab 会先停在不可聚焦的节点上。</p>
 */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

export interface ModalProps {
  isOpen: boolean
  onClose: () => void
  title?: string
  children: ReactNode
  size?: keyof typeof sizeClasses
  closeOnOverlayClick?: boolean
  /**
   * 追加到面板上的类名，用于逐弹窗定制**尺寸策略**（合并顺序在 sizeClasses 之后）。
   *
   * <p>典型用法是给内容长度差异大的多标签弹窗固定高度（如设置页 `h-[620px]`）：
   * 面板高度确定后，内部 `h-full` 才能真正填满、内容区才会稳定地自己滚动；
   * 否则面板按内容撑高，切换标签时整块弹窗会跟着内容忽高忽低。</p>
   *
   * <p>不传则保持「按内容自适应、上限视口」的默认行为。</p>
   */
  panelClassName?: string
  /**
   * 标题只给屏幕阅读器（`aria-labelledby` 仍然指向它），视觉上不占位。
   * 用于内容区自己画标题的弹窗 —— 例如设置弹窗整块自绘（左侧导航通栏到底），
   * 默认那行标题会把通栏布局切掉一截，但不传 title 又会丢掉无障碍名称。
   */
  titleHidden?: boolean
}

export function Modal({
  isOpen,
  onClose,
  title,
  children,
  size = 'md',
  closeOnOverlayClick = true,
  panelClassName,
  titleHidden = false
}: ModalProps) {
  const [mounted, setMounted] = useState(isOpen)
  const [leaving, setLeaving] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const titleId = useId()

  // 保留挂载直到退场动画播完：原先 isOpen=false 立刻 return null，关闭是硬消失
  useEffect(() => {
    if (isOpen) {
      setMounted(true)
      setLeaving(false)
      return
    }
    if (!mounted) return
    setLeaving(true)
    const t = window.setTimeout(() => {
      setMounted(false)
      setLeaving(false)
    }, EXIT_TIMEOUT)
    return () => window.clearTimeout(t)
  }, [isOpen, mounted])

  // Esc 关闭 + Tab 焦点陷阱。仍以 isOpen 为条件挂载（不是 mounted），退场期间不应再响应。
  //
  // 为什么需要陷阱：弹窗只做「焦点移入 + 归还」时，Tab 会一路跑到背后的聊天界面里 ——
  // 键盘用户看不见焦点去了哪，读屏则开始念被遮住的内容。这里把 Tab / Shift+Tab
  // 收在面板内循环，首尾相接。
  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose()
        return
      }
      if (e.key !== 'Tab') return

      const panel = panelRef.current
      if (!panel) return
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      ).filter((el) => el.offsetParent !== null || el === document.activeElement)
      if (focusables.length === 0) {
        // 面板里没有可聚焦项（纯文本弹窗）：把焦点留在面板上，别让它跑出去。
        e.preventDefault()
        panel.focus()
        return
      }

      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      const inside = active instanceof Node && panel.contains(active)

      if (!e.shiftKey && (!inside || active === last)) {
        e.preventDefault()
        first.focus()
      } else if (e.shiftKey && (!inside || active === first)) {
        e.preventDefault()
        last.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  // 打开：记住来源焦点，并把焦点移入面板。
  // 依赖 mounted：首帧 mounted 仍为 false（isOpen 刚变 true，面板尚未渲染），
  // 等 mounted 变 true 面板真正挂载后再落焦点。
  useEffect(() => {
    if (!isOpen) return
    if (!panelRef.current) return
    previousFocusRef.current = document.activeElement as HTMLElement | null
    panelRef.current.focus()
  }, [isOpen, mounted])

  // 卸载后把焦点归还来源元素（元素可能已从 DOM 移除，需判空 + try/catch）
  useEffect(() => {
    if (mounted) return
    const prev = previousFocusRef.current
    previousFocusRef.current = null
    if (!prev || !prev.isConnected) return
    try {
      prev.focus()
    } catch {
      /* 来源元素已从 DOM 移除：不强行抢焦点 */
    }
  }, [mounted])

  if (!mounted) return null

  return (
    <div
      className={cn(
        'fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm',
        leaving ? 'motion-fade-out' : 'motion-pop-in'
      )}
      onClick={closeOnOverlayClick ? onClose : undefined}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
        className={cn(
          // 面板自己限高并纵向排布：遮罩层是 items-center，内容一旦高于视口，
          // 居中会让上下两端同时溢出、被直接切掉（且 overlay 不可滚）。
          // 所以这里必须给面板一个视口相关的上限，把溢出交给内部的 children 区滚动。
          //
          // 注意 calc 里的下划线：Tailwind 任意值用 `_` 表示空格，而 calc 的减号
          // **必须**两侧留空白，否则 `calc(100vh-2rem)` 是非法长度、整条规则被丢弃
          // （静态检查看不出来，表现就是「限高没生效、内容还是被裁」）。
          'relative flex max-h-[calc(100vh_-_2rem)] w-full mx-4 flex-col rounded-xl border border-border bg-popover p-6 shadow-elevation-3',
          'focus:outline-none',
          leaving ? 'motion-fade-out' : 'motion-pop-in',
          sizeClasses[size],
          panelClassName
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {title && (
          <h2
            id={titleId}
            className={cn(
              'mb-4 shrink-0 pr-8 font-serif text-lg font-semibold text-foreground',
              // sr-only 而不是 hidden：hidden 会把它从无障碍树里摘掉，
              // aria-labelledby 就指向了一个读不到的元素。
              titleHidden && 'sr-only'
            )}
          >
            {title}
          </h2>
        )}
        <button
          onClick={onClose}
          className="absolute right-4 top-4 text-muted-foreground transition-colors duration-fast ease-standard hover:text-foreground"
          aria-label="关闭"
        >
          <X className="h-5 w-5" />
        </button>
        {/* min-h-0 是 flex 子项能真正收缩的前提（默认 min-height:auto 会让它拒绝
            比内容更矮，滚动就永远不触发）。标题固定，只有这里滚。 */}
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </div>
    </div>
  )
}