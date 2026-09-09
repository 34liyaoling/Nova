import { useState, useRef, useEffect, type ReactNode } from 'react'
import {
  Code2,
  MessageCircle,
  BarChart3,
  Cpu,
  ChevronDown,
  Check,
} from 'lucide-react'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { Badge } from '@/components/ui'
import { cn } from '@/utils/cn'

/** Map a system code to the appropriate Lucide icon. */
function getSystemIcon(code: string): ReactNode {
  const className = 'h-4 w-4'
  switch (code) {
    case 'coding':
      return <Code2 className={className} />
    case 'chat':
      return <MessageCircle className={className} />
    case 'analysis':
      return <BarChart3 className={className} />
    default:
      return <Cpu className={className} />
  }
}

/**
 * Workspace switcher — a custom dropdown that lists every agent system with
 * its icon, name, description and agent count badge.  The active system is
 * highlighted with a check mark.
 *
 * Built as a standalone component (rather than using the generic `Dropdown`)
 * because each menu row needs richer layout (description + badge + icon).
 */
export function WorkspaceSwitcher() {
  const { systems, currentSystem, currentSystemCode, setSystem } =
    useWorkspaceStore()
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  // Close the menu when clicking outside.
  useEffect(() => {
    if (!open) return
    const handleClickOutside = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [open])

  return (
    <div ref={containerRef} className="relative [-webkit-app-region:no-drag]">
      {/* Trigger button */}
      <button
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-medium transition-colors',
          'hover:bg-accent/50'
        )}
      >
        {currentSystem && getSystemIcon(currentSystem.code)}
        <span className="max-w-[120px] truncate">
          {currentSystem?.name ?? '选择工作区'}
        </span>
        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
      </button>

      {/* Dropdown panel */}
      {open && (
        <div className="fade-in absolute left-0 top-full z-50 mt-1 min-w-[260px] rounded-lg border border-border bg-popover p-1 shadow-lg">
          {systems.map((system) => {
            const isActive = system.code === currentSystemCode
            return (
              <button
                key={system.code}
                onClick={() => {
                  setSystem(system.code)
                  setOpen(false)
                }}
                className={cn(
                  'flex w-full items-start gap-3 rounded-md px-3 py-2.5 text-left transition-colors',
                  isActive ? 'bg-accent/50' : 'hover:bg-accent/30'
                )}
              >
                <div className="mt-0.5 shrink-0 text-muted-foreground">
                  {getSystemIcon(system.code)}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{system.name}</span>
                    <Badge
                      variant="default"
                      className="px-1.5 py-0 text-[10px] font-normal"
                    >
                      {system.agents.length} 个助手
                    </Badge>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {system.description}
                  </p>
                </div>
                {isActive && (
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
