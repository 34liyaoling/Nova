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

export interface ModalProps {
  isOpen: boolean
  onClose: () => void
  title?: string
  children: ReactNode
  size?: keyof typeof sizeClasses
  closeOnOverlayClick?: boolean
}

export function Modal({
  isOpen,
  onClose,
  title,
  children,
  size = 'md',
  closeOnOverlayClick = true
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

  // Esc 关闭：仍以 isOpen 为条件挂载（不是 mounted），退场期间不应再响应
  useEffect(() => {
    if (!isOpen) return
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleEsc)
    return () => document.removeEventListener('keydown', handleEsc)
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
          'relative w-full mx-4 rounded-xl border border-border bg-popover p-6 shadow-elevation-3',
          'focus:outline-none',
          leaving ? 'motion-fade-out' : 'motion-pop-in',
          sizeClasses[size]
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {title && (
          <h2
            id={titleId}
            className="mb-4 pr-8 font-serif text-lg font-semibold text-foreground"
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
        <div>{children}</div>
      </div>
    </div>
  )
}