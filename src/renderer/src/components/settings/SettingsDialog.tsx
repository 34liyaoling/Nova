import { useEffect, useState, type ComponentType, type ReactElement } from 'react'
import { RefreshCw, ShieldCheck, SlidersHorizontal, Sparkles } from 'lucide-react'
import { Modal } from '@/components/ui'
import { cn } from '@/utils/cn'
import { ModelSettingsPanel } from './ModelSettingsPanel'
import { SandboxSettingsPanel } from './SandboxSettingsPanel'
import { SkillSettingsPanel } from './SkillSettingsPanel'
import { UpdateSettingsPanel } from '@/components/update/UpdateSettingsPanel'

interface SettingsSection {
  id: string
  label: string
  icon: ComponentType<{ className?: string }>
  render: () => ReactElement
}

/** 设置分类：一项 = 一个设置页。后续新增设置页往这里加即可。 */
const SECTIONS: SettingsSection[] = [
  {
    id: 'models',
    label: '模型设置',
    icon: SlidersHorizontal,
    render: () => <ModelSettingsPanel />
  },
  {
    id: 'skills',
    label: '技能',
    icon: Sparkles,
    render: () => <SkillSettingsPanel />
  },
  {
    id: 'sandbox',
    label: '权限',
    icon: ShieldCheck,
    render: () => <SandboxSettingsPanel />
  },
  {
    id: 'update',
    label: '软件更新',
    icon: RefreshCw,
    render: () => <UpdateSettingsPanel />
  }
]

export interface SettingsDialogProps {
  isOpen: boolean
  onClose: () => void
  /** 打开时定位的分区 id（聊天输入框的「权限设置…」入口会传 'sandbox'）。 */
  initialSection?: string
}

/** 设置容器 —— 左栏为分类导航，右侧为对应设置页。 */
export function SettingsDialog({ isOpen, onClose, initialSection }: SettingsDialogProps) {
  const [active, setActive] = useState(initialSection ?? 'models')

  // 每次打开都按入口定位：入口可能来自侧栏（默认分区）或输入框（权限分区）。
  // 不用 key 重挂载，是因为用户切过分区后关闭再打开，应回到入口指定的那一页。
  useEffect(() => {
    if (isOpen) setActive(initialSection ?? 'models')
  }, [isOpen, initialSection])

  const section = SECTIONS.find((s) => s.id === active) ?? SECTIONS[0]

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="3xl" title="设置">
      <div className="flex min-h-[420px] gap-8">
        <nav aria-label="设置分类" className="flex w-48 shrink-0 flex-col gap-1">
          {SECTIONS.map((s) => {
            const Icon = s.icon
            const selected = s.id === active
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setActive(s.id)}
                aria-current={selected ? 'true' : undefined}
                className={cn(
                  'flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px]',
                  'transition-colors duration-fast ease-standard',
                  selected
                    ? 'bg-muted font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{s.label}</span>
              </button>
            )
          })}
        </nav>
        <div className="min-w-0 flex-1">{section.render()}</div>
      </div>
    </Modal>
  )
}