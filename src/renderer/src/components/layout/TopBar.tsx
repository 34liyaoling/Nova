import { PanelRightOpen } from 'lucide-react'
import { useChatStore } from '@/stores/chatStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { usePreviewPaneWidth } from '@/hooks/usePreviewPaneWidth'
import { cn } from '@/utils/cn'
import { AppMenuBar } from './AppMenuBar'

/**
 * 顶部条 —— 品牌已移除，左上角换成 Trae Work 式的一组菜单/按钮（见 AppMenuBar）。
 *
 * Code 模式页签不在这里：它已挪到左侧栏最顶上（见 Sidebar）。
 *
 * 窗口按钮也不在这里：`titleBarStyle: 'hidden'` 下两端都由系统画原生控件 ——
 * Windows/Linux 是右上角的叠层按钮（这样 Win11 的 Snap Layouts 才在），
 * macOS 是左上角的红绿灯。因此右侧整片是纯拖拽区，不要往最右端放可点元素；
 * macOS 的左侧还要给红绿灯留白（见 TRAFFIC_LIGHT_GUTTER）。
 */

/**
 * macOS 红绿灯占位宽度。
 *
 * 灯组：3 × 12px 灯泡 + 2 × 8px 间隔 = 52px，从 x=16 起（见主进程 TRAFFIC_LIGHT_X），
 * 右缘 68px，再留 12px 呼吸 → 左侧内容从 80px 起。
 * **主进程改 TRAFFIC_LIGHT_X 或灯泡尺寸时这里必须跟着改。**
 */
const TRAFFIC_LIGHT_GUTTER = 'pl-[80px] pr-3'

export function TopBar() {
  // 右栏宽度直接共用唯一口径（含拖拽自定义值），顶栏右侧占位格与右栏边界
  // 永远对齐——旧写法写死 340px，diff 加宽时本就对不齐。
  const previewResizing = useChatStore((s) => s.previewResizing)
  const previewPaneWidth = usePreviewPaneWidth()
  // 左栏折叠态：左格宽度需随之联动（展开对齐侧栏 250px，折叠收缩为内容宽度）。
  const sidebarCollapsed = useWorkspaceStore((s) => s.sidebarCollapsed)
  // 插件市场占据主画布时右栏被隐藏，顶栏占位同步归零，避免右侧空出一格。
  const marketOpen = useWorkspaceStore((s) => s.marketOpen)
  // 面板关闭后唯一的重新打开入口就在这里（右栏整块卸载，不再留 40px 轨道）。
  const previewOpen = useChatStore((s) => s.previewOpen)
  const setPreviewOpen = useChatStore((s) => s.setPreviewOpen)
  const isMac = window.nova?.platform === 'darwin'

  return (
    <header
      className={cn(
        // 顶栏不画下边界：与左右两侧栏同底色、连成一整块轨道（Mica 可用时即材质），
        // 窗口顶部才不是一条被切出来的横条。
        'flex h-12 shrink-0 items-stretch bg-background',
        // Mica 可用时让开系统材质（见 index.css 的 .nova-mica 段）。
        'mica-surface',
        // 主题过渡表面：与根容器、侧栏、正文区一致，让顶栏底色跟着主题一起过渡。
        'transition-colors duration-slow ease-standard',
        '[-webkit-app-region:drag]'
      )}
    >
      {/* ── Left: 菜单条（折叠 / 搜索 / 编辑 / 查看 / 帮助）──────────────── */}
      {/*
        宽度对齐侧栏，让菜单条与侧栏内容同一条左轴；但不画分界线 —— 顶栏正是被
        那些横穿 48px 的竖线切成三格「表头」的。
        展开态：min-w-[250px] 与侧栏一致（macOS 红绿灯让位后内容更宽时自然撑开，
        宁可宽出几像素也不挤断菜单）；折叠态（侧栏 0）：收缩为内容宽度，不留 250px 空白。
        刻意不加 overflow-hidden：下拉面板是绝对定位、会伸出这一格，裁切会把菜单切掉。
      */}
      <div
        className={cn(
          'flex shrink-0 items-center',
          'transition-[width] duration-base ease-standard',
          sidebarCollapsed ? 'w-auto' : 'min-w-[250px]',
          // macOS 的红绿灯落在左上角，左侧内容必须让开；其余平台（叠层按钮在右上角）
          // 用常规内边距即可。
          isMac ? TRAFFIC_LIGHT_GUTTER : 'px-3'
        )}
      >
        <AppMenuBar />
      </div>

      {/* ── Middle: drag region + 面板关闭时的重开入口 ───────────────────── */}
      {/* 右侧整片是拖拽区，留给系统叠层按钮。唯一的可点元素（打开工具面板）
          要显式 no-drag，并在 Windows/Linux 留出叠层按钮的宽度，不能被它们压住。 */}
      <div className="flex min-w-0 flex-1 items-center justify-end">
        {!previewOpen && !marketOpen ? (
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            aria-expanded={false}
            aria-label="打开工具面板，恢复到关闭前的宽度"
            title="打开面板"
            className={cn(
              'flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground',
              'transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground',
              '[-webkit-app-region:no-drag]',
              // Windows/Linux 的叠层按钮（最小化/最大化/关闭）约 138px，再留 8px 呼吸。
              isMac ? 'mr-3' : 'mr-[146px]'
            )}
          >
            <PanelRightOpen className="h-4 w-4" />
          </button>
        ) : null}
      </div>

      {/* ── Right: 宽度对齐右栏（仅占位，不画分界线）──────────────────── */}
      {/* 宽度和过渡与 PreviewPane 的 aside 完全一致，开合/拖拽都不会错位。 */}
      <div
        style={{ width: marketOpen ? 0 : previewPaneWidth }}
        className={cn(
          'shrink-0',
          !previewResizing && 'transition-[width] duration-fast ease-standard'
        )}
      />
    </header>
  )
}
