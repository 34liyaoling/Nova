import type { ReactNode } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { Dropdown, type DropdownItem } from '@/components/ui'
import { cn } from '@/utils/cn'

/**
 * 设置页的版式基元。
 *
 * <h3>为什么单独抽一层</h3>
 * 改造前每个设置页各写各的：有的用「描边卡片 + 内边距」，有的用「浅色行块 + 间隙」，
 * 同一个「标题 + 说明 + 右侧控件」的结构在三处有三种字号与间距。版式抽到这里之后，
 * 新增设置页只需要摆 Row，不再自己决定留白。
 *
 * <h3>三层结构（与导航栏同一套表面阶梯）</h3>
 * <ul>
 *   <li><b>页面头</b>：等宽眉标（分组名）+ 衬线标题 + 一句说明。衬线是本产品 display 位
 *       既有的声音（空态主标题、弹窗标题都用它），设置页沿用可避免整块界面变成纯无衬线。</li>
 *   <li><b>卡片组</b>：分组标题在卡片**外面**，卡片本身只有一层描边与一档投影 ——
 *       卡片是「一组可操作的设置」，标题不属于卡片内容，放进卡片会让描边切在标题上。</li>
 *   <li><b>行</b>：左「名称 + 说明」、右「控件」。行与行之间用 60% 透明度的细线分隔：
 *       不用线时 5 行以上会糊成一片，用实线又会把卡片切成格子。</li>
 * </ul>
 */

// ──────────────────────────────────────────────────────────────────────────
// 页面与卡片
// ──────────────────────────────────────────────────────────────────────────

export interface SettingsPageProps {
  /** 分组名（导航栏里那一组），等宽小字排在标题上方。 */
  eyebrow: string
  title: string
  description?: ReactNode
  /** 页面级操作（如「重新检测」），固定在标题右侧。 */
  actions?: ReactNode
  children: ReactNode
}

export function SettingsPage({
  eyebrow,
  title,
  description,
  actions,
  children
}: SettingsPageProps): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      {/* pr-11 给弹窗右上角的关闭按钮让位：标题行与它同高，不让开会被压住。 */}
      <header className="flex items-start justify-between gap-6 pr-11">
        <div className="min-w-0">
          <div className="font-mono text-[10px] uppercase leading-4 tracking-[0.22em] text-muted-foreground/70">
            {eyebrow}
          </div>
          <h3 className="mt-1.5 font-serif text-[22px] font-semibold leading-[1.3] tracking-[-0.01em] text-foreground">
            {title}
          </h3>
          {description ? (
            <p className="mt-1.5 max-w-[56ch] text-[12px] leading-[1.7] text-muted-foreground">
              {description}
            </p>
          ) : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-2 pt-4">{actions}</div> : null}
      </header>
      <div className="flex flex-col gap-7">{children}</div>
    </div>
  )
}

export interface SettingsCardProps {
  title?: ReactNode
  /** 卡片标题下的一句补充（很少用，标题本身应能说清这一组是什么）。 */
  description?: ReactNode
  /** 卡片标题右侧的操作（如「新增」）。 */
  action?: ReactNode
  children: ReactNode
  className?: string
}

/** 一组设置：标题在卡片外，卡片内以细线串行。 */
export function SettingsCard({
  title,
  description,
  action,
  children,
  className
}: SettingsCardProps): JSX.Element {
  return (
    <section className={cn('flex flex-col gap-2.5', className)}>
      {title || action ? (
        <div className="flex items-end justify-between gap-4 px-0.5">
          <div className="min-w-0">
            {title ? (
              <h4 className="text-[12.5px] font-medium leading-5 text-foreground/70">
                {title}
              </h4>
            ) : null}
            {description ? (
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground/80">
                {description}
              </p>
            ) : null}
          </div>
          {action ? <div className="flex shrink-0 items-center">{action}</div> : null}
        </div>
      ) : null}
      <div
        className={cn(
          'divide-y divide-border/60 overflow-hidden rounded-xl border border-border bg-card shadow-elevation-1'
        )}
      >
        {children}
      </div>
    </section>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// 行
// ──────────────────────────────────────────────────────────────────────────

export interface SettingsRowProps {
  label: ReactNode
  hint?: ReactNode
  /** 右侧控件区。不传则整行只显示文字（纯展示行）。 */
  children?: ReactNode
  /** 说明较长时用 start 对齐，避免控件被顶到文字块中间。 */
  align?: 'center' | 'start'
  className?: string
}

/** 「名称 + 说明 | 控件」的标准行。 */
export function SettingsRow({
  label,
  hint,
  children,
  align = 'center',
  className
}: SettingsRowProps): JSX.Element {
  return (
    <div
      className={cn(
        'flex gap-6 px-5 py-4',
        align === 'start' ? 'items-start' : 'items-center',
        className
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium leading-5 text-foreground">{label}</div>
        {hint ? (
          <div className="mt-1 max-w-[52ch] text-[11.5px] leading-[1.65] text-muted-foreground">
            {hint}
          </div>
        ) : null}
      </div>
      {children ? (
        <div className="flex shrink-0 items-center gap-2">
          {children}
        </div>
      ) : null}
    </div>
  )
}

/** 卡片内的自由内容块（选项列表、列表、表单）。统一内边距，行与行之间仍由卡片细线分隔。 */
export function SettingsBlock({
  children,
  className
}: {
  children: ReactNode
  className?: string
}): JSX.Element {
  return <div className={cn('px-5 py-4', className)}>{children}</div>
}

// ──────────────────────────────────────────────────────────────────────────
// 控件：下拉 / 单选行 / 底部动作条
// ──────────────────────────────────────────────────────────────────────────

export interface SettingsSelectProps {
  /** 当前值的展示文本。 */
  value: string
  items: DropdownItem[]
  disabled?: boolean
  align?: 'left' | 'right'
  /** 触发区最小宽度，默认 132（够放「仅危险操作」这类四字标签）。 */
  className?: string
}

/**
 * 抽屉式下拉。与行内的「文本按钮」区分：需要从若干选项中择一的设置一律用它，
 * 视觉上等价于参考产品那种「右侧一枚带箭头的描边胶囊」。
 */
export function SettingsSelect({
  value,
  items,
  disabled = false,
  align = 'right',
  className
}: SettingsSelectProps): JSX.Element {
  const trigger = (
    <span
      className={cn(
        'inline-flex h-8 min-w-[132px] items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5',
        'text-[12px] leading-none text-foreground transition-colors duration-fast ease-standard',
        disabled ? 'opacity-50' : 'hover:bg-accent',
        className
      )}
    >
      <span className="truncate">{value}</span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    </span>
  )

  if (disabled) {
    return (
      <span aria-disabled="true" className="cursor-not-allowed">
        {trigger}
      </span>
    )
  }

  return <Dropdown align={align} items={items} trigger={trigger} />
}

export interface SettingsChoiceProps {
  label: ReactNode
  description: ReactNode
  selected: boolean
  onSelect: () => void
  disabled?: boolean
  /** 标签后的附加标记（「当前」「风险较高」等）。 */
  badge?: ReactNode
}

/**
 * 单选行：整行可点，右侧一枚圆点表达选中。
 *
 * <p>替代改造前那种「每个选项各画一个描边框」：选项之间靠行分隔线与选中的浅底表达，
 * 描边框一多，卡片里就会出现四五个互相竞争的框。</p>
 */
export function SettingsChoice({
  label,
  description,
  selected,
  onSelect,
  disabled = false,
  badge
}: SettingsChoiceProps): JSX.Element {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'group flex w-full items-start gap-5 px-5 py-3.5 text-left transition-colors duration-fast ease-standard',
        selected ? 'bg-accent/50' : 'hover:bg-muted/50',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium leading-5 text-foreground">{label}</span>
          {badge}
        </span>
        <span className="mt-0.5 block text-[11.5px] leading-[1.65] text-muted-foreground">
          {description}
        </span>
      </span>
      <span
        className={cn(
          'mt-1 grid h-4 w-4 shrink-0 place-items-center rounded-full border transition-colors duration-fast ease-standard',
          selected
            ? 'border-foreground bg-foreground'
            : 'border-border-strong group-hover:border-muted-foreground'
        )}
      >
        {selected ? <Check className="h-2.5 w-2.5 text-background" strokeWidth={3} /> : null}
      </span>
    </button>
  )
}

/** 单选行容器：只补 radiogroup 语义。 */
export function SettingsChoiceGroup({ children }: { children: ReactNode }): JSX.Element {
  return <div role="radiogroup">{children}</div>
}

/** 状态胶囊：与行内文字同基线的小徽标，用于「未安装」「当前」这类状态。 */
export function SettingsStatusTag({
  children,
  tone = 'neutral'
}: {
  children: ReactNode
  tone?: 'neutral' | 'primary' | 'warn' | 'danger' | 'success'
}): JSX.Element {
  // 底色用实心浅调而不是 10% 透明：10% 的琥珀/红叠在白卡上几乎等于白色，
  // 徽标就只剩一行彩色文字，读不出「这是个状态」。深色主题下再换半透明，
  // 避免浅底块在暗背景上过于刺眼。
  const tones = {
    neutral: 'bg-muted text-muted-foreground',
    primary: 'bg-primary/10 text-foreground',
    warn: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
    danger: 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300',
    success: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
  } as const
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center rounded px-1.5 text-[10.5px] font-medium leading-none',
        tones[tone]
      )}
    >
      {children}
    </span>
  )
}

/**
 * 底部动作条：贴在内容区底部（sticky），滚动时仍够得着「保存」。
 *
 * <p>负边距与页面左右内边距相等，让底色与分隔线通栏；`backdrop-blur` 保证滚过
 * 卡片时下面的字不会透上来。</p>
 */
export function SettingsActionBar({
  hint,
  children
}: {
  hint?: ReactNode
  children: ReactNode
}): JSX.Element {
  return (
    <div className="sticky bottom-0 -mx-8 flex items-center justify-between gap-4 border-t border-border/70 bg-background/90 px-8 py-3 backdrop-blur">
      <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{hint}</span>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}
