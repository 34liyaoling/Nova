import { useState, useEffect, useCallback, type ReactNode } from 'react'
import { Check, X, Info, AlertCircle } from 'lucide-react'
import { cn } from '@/utils/cn'

export type ToastType = 'success' | 'error' | 'info' | 'warning'

interface ToastItem {
  id: number
  type: ToastType
  message: string
}

interface ToastEventData {
  type: ToastType
  message: string
}

const variantConfig: Record<ToastType, { border: string; icon: ReactNode }> = {
  success: {
    border: 'border-green-500/30 bg-green-500/10',
    icon: <Check className="h-5 w-5 text-green-500" />
  },
  error: {
    border: 'border-red-500/30 bg-red-500/10',
    icon: <AlertCircle className="h-5 w-5 text-red-500" />
  },
  info: {
    border: 'border-blue-500/30 bg-blue-500/10',
    icon: <Info className="h-5 w-5 text-blue-500" />
  },
  warning: {
    border: 'border-yellow-500/30 bg-yellow-500/10',
    icon: <AlertCircle className="h-5 w-5 text-yellow-500" />
  }
}

/** 存活时长（进入退场前的展示时间），保留原有 3s 节奏。 */
const TOAST_DURATION = 3000

/** 退场兜底：animationend 未触发时的最晚卸载时间，绝不把卸载绑死在动画时长上。 */
const TOAST_EXIT_TIMEOUT = 400

let toastIdCounter = 0

export function showToast(type: ToastType, message: string): void {
  window.dispatchEvent(
    new CustomEvent('toast:show', {
      detail: { type, message }
    })
  )
}

/**
 * 单条 Toast：自己持有退场状态。
 *
 * 退出链路是「双保险」：
 *   1. 到点 / 点关闭 → leaving=true → 类切到 .motion-toast-out → onAnimationEnd 调 removeToast
 *   2. 同时挂一个固定 400ms 定时器 → removeToast
 * 只靠 (1) 会在动画未触发（或用户手动关闭后动画被打断）时留下一条永不消失的浮层；
 * 只靠 (2) 又会让「手动关闭」和「自然过期」的视觉节奏不一致，所以两者并存。
 */
function ToastRow({
  toast,
  onRemove
}: {
  toast: ToastItem
  onRemove: (id: number) => void
}) {
  const [leaving, setLeaving] = useState(false)
  const config = variantConfig[toast.type]

  // 存活计时：到点后进入退场态，而不是直接移除
  useEffect(() => {
    const timer = window.setTimeout(() => setLeaving(true), TOAST_DURATION)
    return () => window.clearTimeout(timer)
  }, [])

  // 退场兜底：进入退场态后无论如何都要移除（prefers-reduced-motion 下动画约 0.01ms，
  // animationend 仍会触发；但手动关闭等场景不能只依赖它）
  useEffect(() => {
    if (!leaving) return
    const timer = window.setTimeout(() => onRemove(toast.id), TOAST_EXIT_TIMEOUT)
    return () => window.clearTimeout(timer)
  }, [leaving, onRemove, toast.id])

  return (
    <div
      role="status"
      onAnimationEnd={() => {
        // 入场动画的 animationend 不应触发移除，只看退场
        if (leaving) onRemove(toast.id)
      }}
      className={cn(
        'flex items-center gap-3 rounded-lg border px-4 py-3 shadow-elevation-3',
        leaving ? 'motion-toast-out' : 'motion-toast-in',
        config.border
      )}
    >
      {config.icon}
      <span className="text-sm text-foreground">{toast.message}</span>
      <button
        onClick={() => setLeaving(true)}
        className="ml-2 text-muted-foreground transition-colors duration-fast ease-standard hover:text-foreground"
        aria-label="关闭提示"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}

export function ToastContainer() {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const removeToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  useEffect(() => {
    const handleShow = (e: Event) => {
      const detail = (e as CustomEvent).detail as ToastEventData | undefined
      if (!detail) return
      const id = toastIdCounter++
      // 退场与移除交给 ToastRow 自己管理（定时器随其卸载清理）
      setToasts((prev) => [...prev, { id, type: detail.type, message: detail.message }])
    }
    window.addEventListener('toast:show', handleShow)
    return () => window.removeEventListener('toast:show', handleShow)
  }, [])

  return (
    <div
      aria-live="polite"
      className="fixed right-4 top-4 z-50 flex flex-col gap-2"
    >
      {toasts.map((toast) => (
        <ToastRow key={toast.id} toast={toast} onRemove={removeToast} />
      ))}
    </div>
  )
}