import { useState, useRef, useEffect, type ReactNode } from 'react'
import { cn } from '@/utils/cn'

export interface DropdownItem {
  label: string
  onClick: () => void
  icon?: ReactNode
  danger?: boolean
  /** Render a horizontal separator instead of a button row. */
  separator?: boolean
  /** Highlight the row as the current selection (e.g. active theme). */
  active?: boolean
  /** Hover to reveal a right-side submenu. */
  submenu?: DropdownItem[]
}

export interface DropdownProps {
  trigger: ReactNode
  items: DropdownItem[]
  align?: 'left' | 'right'
  /** 弹出方向：bottom=向下(默认)，top=向上。底部工具栏的下拉宜用 top 避免溢出容器 */
  side?: 'bottom' | 'top'
  /** Extra classes for the popup panel (e.g. sizing the width). */
  panelClassName?: string
}

export function Dropdown({
  trigger,
  items,
  align = 'left',
  side = 'bottom',
  panelClassName = '',
}: DropdownProps) {
  const [open, setOpen] = useState(false)
  const [openSub, setOpenSub] = useState<number | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [open])

  const handleItemClick = (item: DropdownItem) => {
    item.onClick()
    setOpen(false)
  }

  const panelBase =
    'fade-in absolute z-50 min-w-[160px] rounded-lg border border-border bg-popover p-1 shadow-lg'

  const renderRow = (item: DropdownItem, onClose: () => void) =>
    item.separator ? (
      <div className="my-1 h-px bg-border" />
    ) : (
      <button
        onClick={onClose}
        className={cn(
          'flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors',
          'hover:bg-accent hover:text-accent-foreground',
          item.active && 'bg-accent/60',
          item.danger
            ? 'text-destructive hover:bg-destructive/10'
            : 'text-foreground'
        )}
      >
        {item.icon && <span className="shrink-0">{item.icon}</span>}
        <span className="min-w-0 flex-1 text-left">{item.label}</span>
        {item.submenu && (
          <span className="shrink-0 text-muted-foreground">›</span>
        )}
        {!item.submenu && item.active && (
          <span className="shrink-0 text-accent-foreground">✓</span>
        )}
      </button>
    )

  return (
    <div ref={containerRef} className="relative inline-block">
      <div
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex cursor-pointer"
      >
        {trigger}
      </div>
      {open && (
        <div
          className={cn(
            panelBase,
            align === 'right' ? 'right-0' : 'left-0',
            side === 'top' ? 'bottom-full mb-1' : 'mt-1',
            panelClassName
          )}
        >
          {items.map((item, index) =>
            item.separator ? (
              <div key={index} className="my-1 h-px bg-border" />
            ) : (
              <div
                key={index}
                className="relative"
                onMouseLeave={() => item.submenu && setOpenSub(null)}
              >
                <div
                  onMouseEnter={() =>
                    item.submenu && setOpenSub((prev) => (prev === index ? null : index))
                  }
                >
                  {renderRow(item, () => handleItemClick(item))}
                </div>
                {item.submenu && openSub === index && (
                  <div
                    className={cn(
                      panelBase,
                      'left-full top-0 ml-1'
                    )}
                  >
                    {item.submenu.map((sub, subIdx) =>
                      sub.separator ? (
                        <div key={subIdx} className="my-1 h-px bg-border" />
                      ) : (
                        <div key={subIdx}>{renderRow(sub, () => handleItemClick(sub))}</div>
                      )
                    )}
                  </div>
                )}
              </div>
            )
          )}
        </div>
      )}
    </div>
  )
}
