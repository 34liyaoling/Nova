import { useChatStore } from '@/stores/chatStore'
import { cn } from '@/utils/cn'

/**
 * 顶部条 —— 只放品牌与拖拽区。
 *
 * Code 模式页签不在这里：它已挪到左侧栏最顶上（见 Sidebar），顶栏左侧因此只剩 "Nova"
 * 这一个静态标识。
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
  // 右栏开合宽度要在这里复刻一份，顶栏右侧那一格才能和右栏边界对齐。
  const previewOpen = useChatStore((s) => s.previewOpen)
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
      {/* ── Left: 品牌 ─────────────────────────────────────────────────── */}
      {/*
        宽度对齐侧栏，让 "Nova" 与侧栏内容同一条左轴；但不画分界线 —— 顶栏正是被
        那些横穿 48px 的竖线切成三格「表头」的。
        用 min-w 而不是 w：macOS 红绿灯让位后内容可能略宽，这时宁可让这一格宽出几
        像素，也不要把品牌挤断；其余平台内容很窄，会被 min-w 兜到 250px。
      */}
      <div
        className={cn(
          'flex min-w-[250px] shrink-0 items-center',
          // macOS 的红绿灯落在左上角，左侧内容必须让开；其余平台（叠层按钮在右上角）
          // 用常规内边距即可。
          isMac ? TRAFFIC_LIGHT_GUTTER : 'px-3'
        )}
      >
        <span className="text-sm font-semibold text-foreground">Nova</span>
      </div>

      {/* ── Middle: drag region ────────────────────────────────────────── */}
      {/* 右侧整片是拖拽区，留给系统叠层按钮。不要往最右端加可点元素。 */}
      <div className="min-w-0 flex-1" />

      {/* ── Right: 宽度对齐右栏（仅占位，不画分界线）──────────────────── */}
      {/* 宽度和过渡必须与 PreviewPane 的 aside 完全一致，否则开合动效会错位。 */}
      <div
        className={cn(
          'shrink-0',
          'transition-[width] duration-base ease-standard',
          previewOpen ? 'w-[340px]' : 'w-10'
        )}
      />
    </header>
  )
}
