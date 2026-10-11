import type { FC } from 'react'
import { AppWindow, ArrowUpRight, FolderSearch, Gamepad2, Terminal } from 'lucide-react'
import { IconModeCode } from '@/components/icons/NovaIcons'
import { cn } from '@/utils/cn'

/**
 * Quick-start prompts shown in the empty state. Clicking fills the input.
 *
 * `hint` 是一句短语级别的补充说明：只有标签（「应用开发」）时，用户仍不知道
 * 点下去会得到什么规模的东西；加一行短语就能区分「四个入口」而不是「四个标签」。
 */
const QUICK_STARTS = [
  {
    label: '应用开发',
    hint: '前后端一体的 Web 应用',
    icon: <AppWindow className="h-3.5 w-3.5" />,
    prompt: '帮我开发一个 Web 应用，包含完整的前后端实现。',
  },
  {
    label: '项目理解',
    hint: '梳理现有代码与业务逻辑',
    icon: <FolderSearch className="h-3.5 w-3.5" />,
    prompt: '帮我理解当前项目的代码结构和业务逻辑。',
  },
  {
    label: '游戏创意',
    hint: '设计并实现一个小游戏',
    icon: <Gamepad2 className="h-3.5 w-3.5" />,
    prompt: '帮我设计并实现一个有趣的小游戏。',
  },
  {
    label: '工具脚本',
    hint: '写一个即拿即用的脚本',
    icon: <Terminal className="h-3.5 w-3.5" />,
    prompt: '帮我编写一个实用的工具脚本。',
  },
]

/** 底纹流光的网格步长，必须与 index.css 里 `.nova-canvas-texture` 的
 *  `background-size: 32px 32px` 一致，亮段才能正好落在格线上。 */
const FLOW_STEP = 32
/** 亮段绘制范围（px）：够大即可，超出部分由 SVG 自身裁掉。 */
const FLOW_SPAN_X = 2560
const FLOW_SPAN_Y = 1440
/** 分组数：同一方向的亮段按 `i % FLOW_GROUPS` 分成若干组，组间给不同
 *  animation-delay。不分组的后果是同一方向所有亮段同相位 —— 会连成一排
 *  「竖条/横条」整体平移，读起来像跑马灯而不是光在网格里流动。 */
const FLOW_GROUPS = 6

/**
 * 生成「沿格线流动的亮段」的 path 数据。
 *
 * 网格线在 CSS 里位于 `k * 32 px` 处、线宽 1px，所以取 `k * 32 + 0.5` 作中心，
 * 1.3px 的描边刚好压在线上。每根线是独立子路径，dash 相位会在子路径起点重置，
 * 因此靠分组 + 不同延迟把相位错开。
 */
function buildFlowPaths(kind: 'rows' | 'cols'): { d: string; delay: number }[] {
  const groups: string[][] = Array.from({ length: FLOW_GROUPS }, () => [])
  let i = 0
  if (kind === 'rows') {
    for (let y = 0.5; y < FLOW_SPAN_Y; y += FLOW_STEP) {
      groups[i % FLOW_GROUPS].push(`M0 ${y}H${FLOW_SPAN_X}`)
      i++
    }
  } else {
    for (let x = 0.5; x < FLOW_SPAN_X; x += FLOW_STEP) {
      groups[i % FLOW_GROUPS].push(`M${x} 0V${FLOW_SPAN_Y}`)
      i++
    }
  }
  return groups.map((segs, g) => ({ d: segs.join(''), delay: g * 1.5 }))
}

const FLOW_ROWS = buildFlowPaths('rows')
const FLOW_COLS = buildFlowPaths('cols')

export interface EmptyStateProps {
  /** 入场渐显：标签 → 标题 → 说明 → 起点卡片依次错峰出现。只给新建任务态开。 */
  animate?: boolean
}

/**
 * 空态 —— 全应用唯一的一处。
 *
 * 无会话（ChatView）与「会话已建立但还没有消息」（MessageList）共用它。
 *
 * ── 为什么不是「居中 + 大标题 + 居中输入框」──────────────────────────────
 * 那是主流 AI 聊天产品（含 Trae）的通用空态范式：所有元素沿中轴对称、输入框悬在
 * 页面正中。它的问题不在好看与否，而在：① 与同类产品几乎无法区分；② 输入框悬在
 * 中部，与「会话建立后输入框落到画布底部」是两套位置，用户每次新建任务都要先
 * 重新找一次输入框；③ 大屏下中轴两侧全是空白，重心发飘。
 *
 * 这里改成**编辑式（editorial）排版**：内容沿一条左轴排布、标题用衬线大字、
 * 标签与序号用等宽小字、分割用发丝线（hairline），加以极淡的图纸网格底纹。
 * 输入框不再是本组件的一部分 —— 它恒定停在画布底部（见 ChatView），空态与
 * 会话态因此共用同一个输入框位置，本组件只负责上方那块「版面」。
 */
export const EmptyState: FC<EmptyStateProps> = ({ animate = false }) => {
  // 快捷提示只负责把文案回填进输入框（ChatInput 监听该事件），不直接发送，
  // 让用户还有机会改一改再发。
  const handleQuickStart = (prompt: string): void => {
    window.dispatchEvent(new CustomEvent('nova:set-input', { detail: { value: prompt } }))
  }

  // 错峰序号：第 n 步起播（n=1 无延迟）。
  const stepAt = (n: number): string | undefined =>
    animate ? cn('motion-hero-in', n > 1 && `motion-hero-in-${n}`) : undefined

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* 图纸底纹：细网格 + 顶部柔光。空态原本是一整片纯白，除了那几行字之外
          没有任何尺度参照，大屏上会空且「飘」；铺一层极淡网格后版面才有落脚的
          底面。纯装饰，不参与命中测试。 */}
      <div aria-hidden className="nova-canvas-texture pointer-events-none absolute inset-0" />

      {/* 沿格线流动的亮段（网格本身不动，见 index.css `.nova-canvas-flow`）。
          必须画在底纹层**之外**：底纹层带 opacity 0.5，白色亮段若在那层里会被
          一起压暗，等于没有。亮段取白色（无色），经过处把那一小截格线「点亮」。 */}
      <svg
        aria-hidden
        className="nova-canvas-flow pointer-events-none absolute inset-0 h-full w-full"
      >
        {FLOW_ROWS.map((p, i) => (
          <path
            key={`flow-row-${i}`}
            className="nova-flow-line nova-flow-line--x"
            d={p.d}
            style={{ animationDelay: `-${p.delay}s` }}
          />
        ))}
        {FLOW_COLS.map((p, i) => (
          <path
            key={`flow-col-${i}`}
            className="nova-flow-line nova-flow-line--y"
            d={p.d}
            style={{ animationDelay: `-${p.delay}s` }}
          />
        ))}
      </svg>

      {/* 版面区独立滚动：窗口矮的时候内容整体上移即可，不会把底部输入框顶出可视区。 */}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        {/* justify-center：整组（报头 → 标题 → 说明 → 快速开始）垂直居中，留白在
            上下均分。此前靠快速开始块的 mt-auto 把它压到列底，中间被撑出一大片空洞
            （说明与卡片之间）。居中后不再有中部空洞，且因为整体仍是左对齐，不会退回
            Trae 那种中轴对称的落地页观感。 */}
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col justify-center px-6 py-10 md:px-10">
          {/* ── 报头：主色短竖条 + 等宽小标签 ─────────────────────────── */}
          <div className={cn('flex items-center gap-3', stepAt(1))}>
            <span className="h-4 w-[3px] rounded-full bg-primary" />
            <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
              New Task
            </span>
          </div>

          {/* ── 标题行：模式图标 + 衬线大字 ─────────────────────────────
              图标是「Start Design」的模式身份锚点（与侧栏 Design 胶囊同一个
              IconModeCode，两处自洽）。重写时曾被删成纯文字报头，用户明确要求
              找回，因此放在标题左侧原位 —— 要的是「图标回来」，不是整版回退。 */}
          <div className={cn('mt-5 flex items-center gap-3', stepAt(2))}>
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl">
              <IconModeCode className="h-6 w-6 text-foreground" />
            </span>
            <h1 className="font-serif text-4xl font-semibold leading-[1.1] tracking-tight text-foreground">
              Start Design
            </h1>
          </div>

          {/* ── 说明：左对齐、限宽，与标题同一条左轴 ──────────────────── */}
          <p
            className={cn(
              'mt-4 max-w-md text-sm leading-relaxed text-muted-foreground',
              stepAt(3)
            )}
          >
            一个本地优先的 AI 开发工作空间，帮你编写代码、调试 Bug、优化性能，交付生产级代码产物。
          </p>

          {/* ── 起点：编号索引式卡片。紧跟说明下方（mt-10），不再用 mt-auto 压到
                 列底 —— 那会在说明与卡片之间撑出一大片空洞。整组垂直居中后，
                 留白只出现在整组的上方与下方。 */}
          <div className={cn('mt-10', stepAt(4))}>
            <div className="flex items-center gap-3">
              <span className="shrink-0 font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground/80">
                快速开始
              </span>
              <span className="h-px flex-1 bg-border" />
            </div>

            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {QUICK_STARTS.map((item, i) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => handleQuickStart(item.prompt)}
                  className={cn(
                    'group flex items-center gap-3 rounded-xl border border-border bg-card/70 px-3.5 py-2.5 text-left',
                    'transition-colors duration-fast ease-standard',
                    'hover:border-primary/40 hover:bg-accent/40'
                  )}
                >
                  {/* 序号用等宽数字：四张卡的序号等宽，左轴才会真正对齐 */}
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground/60">
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  <span className="shrink-0 text-muted-foreground">{item.icon}</span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {item.label}
                    </span>
                    <span className="truncate text-[11px] text-muted-foreground/80">
                      {item.hint}
                    </span>
                  </span>
                  {/* 箭头只在悬停时现身：静止时四张卡保持安静，悬停时才「指出去」 */}
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-fast ease-standard group-hover:opacity-100" />
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default EmptyState
