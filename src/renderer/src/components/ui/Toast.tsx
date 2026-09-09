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

let toastIdCounter = 0

export function showToast(type: ToastType, message: string): void {
  window.dispatchEvent(
    new CustomEvent('toast:show', {
      detail: { type, message }
    })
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
      setToasts((prev) => [...prev, { id, type: detail.type, message: detail.message }])
      setTimeout(() => removeToast(id), 3000)
    }
    window.addEventListener('toast:show', handleShow)
    return () => window.removeEventListener('toast:show', handleShow)
  }, [removeToast])

  return (
    <div className="fixed right-4 top-4 z-50 flex flex-col gap-2">
      {toasts.map((toast) => {
        const config = variantConfig[toast.type]
        return (
          <div
            key={toast.id}
            className={cn(
              'fade-in flex items-center gap-3 rounded-lg border px-4 py-3 shadow-lg',
              config.border
            )}
          >
            {config.icon}
            <span className="text-sm text-foreground">{toast.message}</span>
            <button
              onClick={() => removeToast(toast.id)}
              className="ml-2 text-muted-foreground transition-colors hover:text-foreground"
              aria-label="Close toast"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
