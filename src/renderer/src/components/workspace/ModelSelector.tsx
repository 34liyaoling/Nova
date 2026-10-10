import { Cpu, ChevronDown, Check } from 'lucide-react'
import { Dropdown } from '@/components/ui'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { cn } from '@/utils/cn'
import type { DropdownItem } from '@/components/ui'

// ──────────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────────

export interface ModelSelectorProps {
  /** Optional className for the trigger wrapper */
  className?: string
}

// ──────────────────────────────────────────────────────────────────────────
// Trigger button
// ──────────────────────────────────────────────────────────────────────────

function Trigger({
  modelName,
  disabled,
  className
}: {
  modelName: string
  disabled?: boolean
  className?: string
}) {
  return (
    <div
      className={cn(
        'inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-sm shadow-elevation-1 transition-colors',
        disabled ? 'cursor-default opacity-60' : 'cursor-pointer hover:bg-accent/5',
        className
      )}
    >
      <Cpu className="h-4 w-4 text-muted-foreground" />
      <span className="font-medium text-foreground">{modelName}</span>
      {!disabled && (
        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
      )}
    </div>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// Main component
// ──────────────────────────────────────────────────────────────────────────

export function ModelSelector({ className }: ModelSelectorProps) {
  const models = useWorkspaceStore((s) => s.models)
  const selectedModel = useWorkspaceStore((s) => s.selectedModel)
  const setModel = useWorkspaceStore((s) => s.setModel)

  // Find the currently selected model's display name（优先官方版本号）
  const currentModel = models.find((m) => m.id === selectedModel)
  const displayName = currentModel?.display_name ?? currentModel?.name ?? selectedModel ?? '选择模型'

  // Build dropdown items
  const items: DropdownItem[] = models.map((model) => ({
    label: `${model.display_name ?? model.name} · ${model.provider}`,
    onClick: () => setModel(model.id),
    icon:
      model.id === selectedModel ? (
        <Check className="h-3.5 w-3.5 text-accent-foreground" />
      ) : (
        <span className="h-3.5 w-3.5" />
      )
  }))

  // If no models are loaded, render a disabled-looking trigger
  if (models.length === 0) {
    return (
      <Trigger
        modelName={displayName}
        disabled
        className={className}
      />
    )
  }

  return (
    <Dropdown
      trigger={<Trigger modelName={displayName} className={className} />}
      items={items}
    />
  )
}
