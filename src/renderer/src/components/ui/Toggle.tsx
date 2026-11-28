import { cn } from '@/utils/cn'

export interface ToggleProps {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  /** 无障碍名称。开关本身没有可见文字，必须由调用方给一个能读出来的名字。 */
  label: string
  className?: string
}

/**
 * 开关。
 *
 * <p>用原生 `button` + `role="switch"`，而不是 checkbox 套样式：
 * 键盘（Tab 聚焦、空格/回车切换）与读屏（播报开/关状态）都能直接用，不需要补 JS。</p>
 *
 * <p>尺寸取 36×20，圆点 16。这是设置页里最小的可点目标——再小会难点准，
 * 再大就会在一行说明文字旁边显得喧宾夺主。</p>
 */
export function Toggle({
  checked,
  onChange,
  disabled = false,
  label,
  className
}: ToggleProps): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        checked ? 'bg-primary' : 'bg-muted-foreground/30',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
        className
      )}
    >
      <span
        className={cn(
          'inline-block h-4 w-4 rounded-full bg-background shadow-sm transition-transform',
          checked ? 'translate-x-[18px]' : 'translate-x-0.5'
        )}
      />
    </button>
  )
}
