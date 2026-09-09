import { type ReactNode } from 'react'
import { Code2, LayoutTemplate, Sparkles } from 'lucide-react'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { showToast } from '@/components/ui'
import { cn } from '@/utils/cn'

export interface TopBarProps {
  onOpenSettings: () => void
}

interface ModeTab {
  key: string
  label: string
  icon?: ReactNode
  /** System codes that this tab maps to (first matching existing system wins). */
  systemCodes: string[]
}

/**
 * Top navigation bar — Trae-style: logo + Work/Code/Design mode tabs on the
 * left, drag region on the right for window movement.
 *
 * The bar itself is a drag region for window movement; interactive elements
 * opt out via `-webkit-app-region: no-drag`.
 */
const MODE_TABS: ModeTab[] = [
  { key: 'work', label: 'Work', systemCodes: ['chat', 'default', 'chat-agent'] },
  { key: 'code', label: 'Code', icon: <Code2 className="h-3.5 w-3.5" />, systemCodes: ['coding'] },
  { key: 'design', label: 'Design', icon: <LayoutTemplate className="h-3.5 w-3.5" />, systemCodes: ['analysis'] },
]

export function TopBar({ onOpenSettings }: TopBarProps) {
  const { systems, currentSystemCode, setSystem } = useWorkspaceStore()

  // ── Active mode tab ─────────────────────────────────────────────────
  const activeTabKey =
    MODE_TABS.find((tab) => tab.systemCodes.includes(currentSystemCode))?.key ??
    'work'

  const handleSwitchTab = (tab: ModeTab) => {
    const target = systems.find((s) => tab.systemCodes.includes(s.code))
    if (!target) {
      showToast('info', `当前没有可用的「${tab.label}」工作区`)
      return
    }
    setSystem(target.code)
  }

  return (
    <header
      className={cn(
        'flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-3',
        '[-webkit-app-region:drag]'
      )}
    >
      {/* ── Left: logo + mode tabs ─────────────────────────────────────── */}
      <div className="flex min-w-0 items-center gap-3 [-webkit-app-region:no-drag]">
        <div className="flex items-center gap-1.5">
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <span className="text-sm font-semibold text-foreground">Nova</span>
        </div>

        {/* Mode tabs */}
        <nav className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
          {MODE_TABS.map((tab) => {
            const isActive = tab.key === activeTabKey
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => handleSwitchTab(tab)}
                className={cn(
                  'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  isActive
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {tab.icon}
                {tab.label}
              </button>
            )
          })}
        </nav>
      </div>
    </header>
  )
}
