import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  type TextareaHTMLAttributes
} from 'react'
import { cn } from '@/utils/cn'

const variantClasses = {
  default: 'border border-border bg-input',
  quiet: 'border border-transparent bg-surface-sunken'
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  variant?: keyof typeof variantClasses
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, variant = 'default', onChange, ...props }, ref) => {
    const internalRef = useRef<HTMLTextAreaElement | null>(null)

    const resize = useCallback(() => {
      const el = internalRef.current
      if (el) {
        el.style.height = 'auto'
        el.style.height = `${el.scrollHeight}px`
      }
    }, [])

    useEffect(() => {
      resize()
    }, [resize])

    const setRef = useCallback(
      (el: HTMLTextAreaElement | null) => {
        internalRef.current = el
        if (typeof ref === 'function') {
          ref(el)
        } else if (ref) {
          ref.current = el
        }
      },
      [ref]
    )

    const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      resize()
      onChange?.(e)
    }

    return (
      <textarea
        ref={setRef}
        onChange={handleInput}
        className={cn(
          'w-full resize-none overflow-hidden rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground/60',
          'transition-colors',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          'disabled:cursor-not-allowed disabled:opacity-50',
          variantClasses[variant],
          className
        )}
        {...props}
      />
    )
  }
)

Textarea.displayName = 'Textarea'
