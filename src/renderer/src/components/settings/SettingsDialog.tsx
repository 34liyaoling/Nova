import { useEffect, useState, type ComponentType, type ReactElement } from 'react'
import { Cpu, MessageSquare, RefreshCw, ShieldCheck, SlidersHorizontal } from 'lucide-react'
import { Modal } from '@/components/ui'
import { cn } from '@/utils/cn'
import { ModelSettingsPanel } from './ModelSettingsPanel'
import { SandboxSettingsPanel } from './SandboxSettingsPanel'
import { RuntimeSettingsPanel } from './RuntimeSettingsPanel'
import { QqBotSettingsPanel } from './QqBotSettingsPanel'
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
    id: 'runtime',
    label: '环境配置',
    icon: Cpu,
    render: () => <RuntimeSettingsPanel />
  },
  {
    id: 'sandbox',
    label: '权限',
    icon: ShieldCheck,
    render: () => <SandboxSettingsPanel />
  },
  {
    id: 'qqbot',
    label: 'QQ 机器人',
    icon: MessageSquare,
    render: () => <QqBotSettingsPanel />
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
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      size="3xl"
      title="设置"
      // 固定高度：几个设置页内容长度差很多（更新页只有两行、权限页五个区块），
      // 面板若按内容撑高，切标签时整块弹窗会忽高忽低。定高后面板尺寸只由窗口决定，
      // 内容再多也只是内部滚动。
      //
      // `h-[620px] max-h-[72vh]` 等价 min(72vh, 620px)：大窗口下恒定 620（不显得空），
      // 矮窗口下被 72vh 压住（不溢出视口）。刻意不用 `h-[min(72vh,620px)]` ——
      // Tailwind 任意值里的函数式写法容易在逗号/空格上踩坑，两个普通类更稳。
      panelClassName="h-[620px] max-h-[72vh]"
    >
      {/*
        面板高度已由 Modal 定住（h-[620px]），这里 h-full 填满它：
        左导航固定、右栏自己滚，切换设置页时弹窗尺寸不再变化。
      */}
      <div className="flex h-full gap-8">
        <nav
          aria-label="设置分类"
          className="flex w-48 shrink-0 flex-col gap-1 overflow-y-auto"
        >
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
        {/* 右侧独立滚动：权限页有 5 个区块，必然超过一屏。pr-1 给滚动条留位，
            避免滚动条压在卡片边框上。 */}
        <div className="min-w-0 flex-1 overflow-y-auto pr-1">{section.render()}</div>
      </div>
    </Modal>
  )
}