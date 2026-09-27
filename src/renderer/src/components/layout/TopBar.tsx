import { type ReactNode } from 'react'
import { Code2, Sparkles } from 'lucide-react'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { showToast } from '@/components/ui'
import { cn } from '@/utils/cn'

interface ModeTab {
  key: string
  label: string
  icon?: ReactNode
  /** System codes that this tab maps to (first matching existing system wins). */
  systemCodes: string[]
}

/**
 * Top navigation bar — Trae-style: logo + Code mode tab on the
 * left, drag region on the right for window movement.
 *
 * The bar itself is a drag region for window movement; interactive elements
 * opt out via `-webkit-app-region: no-drag`.
 *
 * 窗口按钮不在这里：`titleBarStyle: 'hidden'` 下两端都由系统画原生控件 ——
 * Windows/Linux 是右上角的叠层按钮（这样 Win11 的 Snap Layouts 才在），
 * macOS 是左上角的红绿灯。因此右侧整片是纯拖拽区，不要往最右端放可点元素；
 * macOS 的左侧还要给红绿灯留白（见 TRAFFIC_LIGHT_GUTTER）。
 */
const MODE_TABS: ModeTab[] = [
  { key: 'code', label: 'Code', icon: <Code2 className="h-3.5 w-3.5" />, systemCodes: ['coding'] },
]

/**
 * macOS 红绿灯占位宽度。
 *
 * 灯组：3 × 12px 灯泡 + 2 × 8px 间隔 = 52px，从 x=16 起（见主进程 TRAFFIC_LIGHT_X），
 * 右缘 68px，再留 12px 呼吸 → 左侧内容从 80px 起。
 * **主进程改 TRAFFIC_LIGHT_X 或灯泡尺寸时这里必须跟着改。**
 */
const TRAFFIC_LIGHT_GUTTER = 'pl-[80px] pr-3'

export function TopBar() {
  const { systems, currentSystemCode, setSystem } = useWorkspaceStore()
  const isMac = window.nova?.platform === 'darwin'

  // ── Active mode tab ─────────────────────────────────────────────────
  // 只剩 Code 一个模式：未匹配到 system 时也高亮 Code，避免出现「无选中」的视觉状态
  const activeTabKey =
    MODE_TABS.find((tab) => tab.systemCodes.includes(currentSystemCode))?.key ??
    'code'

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
        'flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-background',
        // Mica 可用时让开系统材质（见 index.css 的 .nova-mica 段）。
        'mica-surface',
        // macOS 的红绿灯落在左上角，左侧内容必须让开；其余平台（叠层按钮在右上角）
        // 用常规内边距即可。
        isMac ? TRAFFIC_LIGHT_GUTTER : 'px-3',
        // 主题过渡表面：与根容器、侧栏、正文区一致，让顶栏底色跟着主题一起过渡。
        'transition-colors duration-slow ease-standard',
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
                  'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-fast ease-standard',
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

      {/* 右侧整片是拖拽区，留给系统叠层按钮。不要往最右端加可点元素。 */}
    </header>
  )
}
