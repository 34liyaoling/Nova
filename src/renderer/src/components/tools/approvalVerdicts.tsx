import { AlertTriangle, Check } from 'lucide-react'
import { toolActionIcon } from '@/components/icons/NovaIcons'
import type { ActionProfile } from '@shared/types'
import { cn } from '@/utils/cn'

/**
 * 审批卡上的「结论行」与动作图标。
 *
 * <p>从 `ApprovalCard.tsx` 拆出：两个 verdict 只吃 `ActionProfile`，与审批状态机
 * （pending / 记住规则 / 倒计时）无关。原来它们夹在 679 行里，改配色都要先滚过整张卡片。</p>
 *
 * <p>为什么值得单独成型：这一块是**用户做决定的唯一依据** —— 结论一样但依据不同，
 * 可信度差得远（"服务自己声明的"和"我们按工具名猜的"不是一回事），所以两种依据各写一行。</p>
 */

/** 按工具名取动作图标（与时间线共用同一套，审批卡上看到的形状 = 时间线上看到的形状）。 */
function ActionIcon({ toolName }: { toolName?: string }) {
  const Icon = toolActionIcon(toolName)
  return <Icon className="h-4 w-4" />
}

/**
 * 动作画像的**结论行**。
 *
 * <p>审批卡原来只把参数原文摊开给用户看 —— 三行 `rm` / `-rf` / `D://项目` 是数据，
 * 不是结论。这里把它翻成一句人能直接用来做决定的话，并标出**依据**：
 * 结论一样但依据不同，可信度差得远（"服务自己声明的"和"我们按工具名猜的"不是一回事）。</p>
 */
function ActionVerdict({
  profile,
  onTrust
}: {
  profile: ActionProfile
  /** 仅 MCP：把该服务标记为信任（只读工具以后不再逐次询问）。 */
  onTrust?: () => void
}): JSX.Element {
  if (profile.kind === 'mcp') return <McpVerdict profile={profile} onTrust={onTrust} />

  const outside = profile.targets.filter((t) => t.reason === 'out-of-scope')
  const opaque = profile.targets.filter((t) => t.reason !== 'out-of-scope')
  const shown = outside.slice(0, 3)
  const rest = outside.length - shown.length

  const risky = outside.length > 0 || profile.irreversible
  const warn = !risky && opaque.length > 0
  const tone = risky
    ? 'border-destructive/30 bg-destructive/5 text-destructive'
    : warn
      ? 'border-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-400'
      : 'border-border/70 bg-surface-sunken text-muted-foreground'

  const title = outside.length
    ? `会访问 ${outside.length} 个工作目录外的位置`
    : opaque.length
      ? '该命令无法静态校验路径'
      : '只会在工作目录内操作'

  return (
    <div className={cn('mt-3 rounded-lg border px-3 py-2 text-xs', tone)}>
      <div className="flex items-start gap-2">
        {risky || warn ? (
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        ) : (
          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">{title}</p>
          {shown.length > 0 ? (
            <ul className="space-y-0.5 font-mono text-[11px] text-foreground/80">
              {shown.map((t) => (
                <li key={t.path} className="break-all">
                  {t.path}
                </li>
              ))}
              {rest > 0 ? <li className="text-muted-foreground">…另有 {rest} 个</li> : null}
            </ul>
          ) : null}
          {opaque.length > 0 && outside.length > 0 ? (
            <p className="text-[11px] text-foreground/70">
              另有 {opaque.length} 个目标因变量展开或内联脚本无法提前确定。
            </p>
          ) : null}
          {opaque.length > 0 && outside.length === 0 ? (
            <p className="text-[11px] text-foreground/70">
              命令含变量或内联脚本，落点要等执行时才成形 —— 无法提前确认它碰哪些文件。
            </p>
          ) : null}
          {profile.irreversible ? (
            <p className="text-[11px]">包含不可逆操作（删除 / 覆盖 / 外发），执行后无法撤销。</p>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/** MCP 动作的结论行：说的是"它会做什么、依据是什么"，而不是"它叫什么工具"。 */
function McpVerdict({
  profile,
  onTrust
}: {
  profile: ActionProfile
  onTrust?: () => void
}): JSX.Element {
  const mcp = profile.mcp
  const outside = profile.targets
  const risky = profile.irreversible
  const unknown = profile.effect === 'unknown'

  const title =
    profile.effect === 'read'
      ? '只读操作，不修改任何东西'
      : profile.effect === 'additive'
        ? '会新增内容，不覆盖已有内容'
        : profile.effect === 'destructive'
          ? '可能覆盖或删除，执行后无法撤销'
          : '这个工具没有声明自己的行为'

  const basisLine =
    profile.basis === 'annotation'
      ? `依据：${mcp?.server ?? '该服务'} 自己声明的行为（你已信任该服务）`
      : profile.basis === 'heuristic'
        ? '依据：工具名的写类特征（该服务未声明行为）'
        : '依据：该服务未声明行为，按最坏情况处理'

  const tone = risky
    ? 'border-destructive/30 bg-destructive/5 text-destructive'
    : unknown
      ? 'border-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-400'
      : 'border-border/70 bg-surface-sunken text-muted-foreground'

  return (
    <div className={cn('mt-3 rounded-lg border px-3 py-2 text-xs', tone)}>
      <div className="flex items-start gap-2">
        {risky || unknown ? (
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        ) : (
          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">
            {title}
            {mcp ? <span className="ml-1.5 font-mono text-[11px] opacity-70">{mcp.tool}</span> : null}
          </p>
          {outside.length > 0 ? (
            <ul className="space-y-0.5 font-mono text-[11px] text-foreground/80">
              {outside.slice(0, 3).map((t) => (
                <li key={t.path} className="break-all">
                  工作目录外：{t.path}
                </li>
              ))}
            </ul>
          ) : null}
          {mcp?.external ? (
            <p className="text-[11px] text-foreground/70">
              会与外部系统交互（{mcp.server}）—— 风险不在本地文件上，点之前请确认这一步是否必要。
            </p>
          ) : null}
          <p className="text-[11px] text-foreground/60">{basisLine}</p>
          {!mcp?.trusted && onTrust && mcp ? (
            <button
              type="button"
              onClick={onTrust}
              className="text-[11px] text-foreground/80 underline decoration-dotted underline-offset-2 hover:text-foreground"
            >
              信任「{mcp.server}」的只读工具（以后不再逐次询问）
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export { ActionIcon, ActionVerdict }
