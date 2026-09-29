import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from 'react'
import { cn } from '@/utils/cn'

const variantClasses = {
  default: 'border border-border bg-input',
  quiet: 'border border-transparent bg-surface-sunken'
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  variant?: keyof typeof variantClasses
  label?: string
  helperText?: string
  errorText?: string
  leftIcon?: ReactNode
  rightAction?: ReactNode
}

export const Input = forwardRef<HTMLInputElement, InputProps>(
  (
    {
      className,
      variant = 'default',
      label,
      helperText,
      errorText,
      leftIcon,
      rightAction,
      id,
      ...props
    },
    ref
  ) => {
    const generatedId = useId()
    const inputId = id || generatedId

    return (
      <div className="flex flex-col gap-1.5">
        {label && (
          <label htmlFor={inputId} className="text-sm font-medium text-foreground">
            {label}
          </label>
        )}
        <div className="relative flex items-center">
          {leftIcon && (
            <span className="pointer-events-none absolute left-3 flex items-center text-muted-foreground">
              {leftIcon}
            </span>
          )}
          <input
            ref={ref}
            id={inputId}
            className={cn(
              'h-10 w-full rounded-lg px-3 text-sm text-foreground placeholder:text-muted-foreground/60',
              'transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              'disabled:cursor-not-allowed disabled:opacity-50',
              variantClasses[variant],
              leftIcon && 'pl-9',
              rightAction && 'pr-10',
              errorText && 'border-destructive focus-visible:ring-destructive',
              className
            )}
            {...props}
          />
          {rightAction && (
            <span className="absolute right-3 flex items-center">{rightAction}</span>
          )}
        </div>
        {errorText ? (
          <span className="text-xs text-destructive">{errorText}</span>
        ) : helperText ? (
          <span className="text-xs text-muted-foreground">{helperText}</span>
        ) : null}
      </div>
    )
  }
)

Input.displayName = 'Input'
