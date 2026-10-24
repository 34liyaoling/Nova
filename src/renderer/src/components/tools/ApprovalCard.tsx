import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, CheckCheck, Clock, Loader2, ShieldOff, X } from 'lucide-react'
import { Badge, Button } from '@/components/ui'
import { showToast } from '@/components/ui'
import {
  toolActionIcon,
  IconStatusSuccess,
  IconStatusError,
} from '@/components/icons/NovaIcons'
import { useChatStore, useRun } from '@/stores/chatStore'
import { DANGEROUS_TOOLS } from '@/utils/constants'
import { isSafeCommandVerb, RULE_IMMUNE_TOOLS } from '@shared/types'
import { getToolLabel } from './ToolCallCard'
import { cn } from '@/utils/cn'

export interface ApprovalCardProps {
  conversationId: number
}

// ──────────────────────────────────────────────────────────────────────────
// Helpers: 工具名 → 中文动作 / 参数中文标签
// ──────────────────────────────────────────────────────────────────────────

const TOOL_ACTION_MAP: Record<string, string> = {
  delete_file: '删除文件',
  run_command: '执行命令',
  write_file: '写入文件',
  edit_file: '编辑文件',
  create_file: '创建文件',
  read_file: '读取文件',
  list_directory: '浏览目录',
  run_skill: '执行技能',
}

const ARG_KEY_LABELS: Record<string, string> = {
  path: '路径',
  command: '命令',
  content: '内容',
  oldText: '原文本',
  newText: '新文本',
  cwd: '工作目录',
  name: '技能名',
  file: '附加文件',
  tool: '子工具',
  arguments: '参数',
}

interface FormattedArg {
  key: string
  value: string
}

/** 参数可能是 JSON 字符串或已解析对象，统一成可展示的键值对。 */
function formatArguments(raw?: string | Record<string, unknown>): FormattedArg[] {
  if (!raw) return []

  let obj: Record<string, unknown>
  if (typeof raw === 'object') {
    obj = raw
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return [{ key: '参数', value: raw }]
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [{ key: '参数', value: String(parsed) }]
    }
    obj = parsed as Record<string, unknown>
  }

  return Object.entries(obj).map(([key, val]) => ({
    key: ARG_KEY_LABELS[key] ?? key,
    value:
      typeof val === 'string'
        ? val
        : typeof val === 'object' && val !== null
          ? JSON.stringify(val)
          : String(val),
  }))
}

/** 按工具名取动作图标（与时间线共用同一套，审批卡上看到的形状 = 时间线上看到的形状）。 */
function ActionIcon({ toolName }: { toolName?: string }) {
  const Icon = toolActionIcon(toolName)
  return <Icon className="h-4 w-4" />
}

// ──────────────────────────────────────────────────────────────────────────
// 内联授权卡片：随消息流出现在对话末尾，不遮挡内容（Trae 式）
// ──────────────────────────────────────────────────────────────────────────

export function ApprovalCard({ conversationId }: ApprovalCardProps) {
  const run = useRun(conversationId)
  const pendingApproval = run.pendingApproval
  const approvalExpired = run.approvalExpired
  const submitApproval = useChatStore((s) => s.submitApproval)
  const [submitting, setSubmitting] = useState(false)
  // 提交成功后 store 会立刻清掉 pendingApproval，卡片若跟着消失，用户点完「允许」
  // 只会看到卡片凭空不见。本地短暂保留一个收尾态，给出「决定已生效」的确认。
  // note 是"这个决定之外附带的信息"（本轮不再询问 / 以后不再询问 xx 命令）。
  // 早先这些是丢给右上角 toast 的，但点完按钮后视线还在卡片上，抬头去角落找一行字
  // 才是真正的断点 —— 现在收尾态和附带信息都留在原地。
  const [settled, setSettled] = useState<null | {
    approved: boolean
    action: string
    note?: string
  }>(null)

  useEffect(() => {
    if (!settled) return
    const timer = setTimeout(() => setSettled(null), 1600)
    return () => clearTimeout(timer)
  }, [settled])

  // 失败信息也一样：卡片还在原地等着用户再选一次，提示就该出现在按钮旁边，
  // 而不是让用户去屏幕上别的地方找一行红字。
  const [cardError, setCardError] = useState<string | null>(null)
  useEffect(() => setCardError(null), [pendingApproval?.toolCallId])

  const toolName = pendingApproval?.toolName
  const action = toolName ? (TOOL_ACTION_MAP[toolName] ?? getToolLabel(toolName)) : '执行操作'
  const isDangerous = toolName
    ? DANGEROUS_TOOLS.includes(toolName) || toolName.startsWith('mcp__')
    : false

  const args = useMemo(
    () => formatArguments(pendingApproval?.arguments),
    [pendingApproval?.arguments]
  )

  const decide = useCallback(
    async (approved: boolean, remember?: 'always', note?: string) => {
      if (!pendingApproval?.toolCallId) return
      setSubmitting(true)
      try {
        const ok = await submitApproval(
          conversationId,
          pendingApproval.toolCallId,
          approved,
          undefined,
          remember
        )
        if (!ok) {
          // 后端已判超时（409）：卡片已由 store 转成「已超时」，这里不能再报成功
          showToast('info', '这次授权已超时，操作已按取消处理')
          return
        }
        // 成功路径不弹 toast：反馈就留在卡片原位（settled），
        // 否则同一件事在屏幕上出现两次、还分处两个角落。
        setSettled({ approved, action, note })
      } catch {
        setCardError('提交授权结果失败，请重试')
      } finally {
        setSubmitting(false)
      }
    },
    [pendingApproval, conversationId, submitApproval, action]
  )

  /**
   * 「不再审核」= 给这个工具写一条 allow 规则，然后放行本次。
   *
   * <p>顺序：先写规则、再放行。反过来的话，规则写失败时本次已经被放行，
   * 用户会以为"以后都不问了"，实际下次照样弹。</p>
   *
   * <p>免疫工具（run_command / delete_file）不渲染这个按钮：后端会忽略那些规则，
   * 点了也不生效，等于骗用户。</p>
   */
  const allowForever = useCallback(
    async (commandPrefix?: string): Promise<void> => {
      if (!toolName) return
      try {
        const res = await window.nova.upsertSandboxRule({
          tool: toolName,
          action: 'allow',
          ...(commandPrefix ? { commandPrefix } : {})
        })
        if (!res.ok) {
          setCardError('这个工具不能被规则放宽')
          return
        }
        // 规则已写成功，接着放行本次；「以后不再询问 X」并入收尾态，
        // 不再单独弹一条 toast（那会和「已允许」并排堆在角落，读起来像两件事）。
        await decide(true, 'always', commandPrefix ? `以后不再询问 ${commandPrefix} 命令` : '以后不再询问这个工具')
      } catch {
        setCardError('保存规则失败，请重试')
      }
    },
    [toolName, decide]
  )

  /** run_command 的"不再审核"收窄到命令首词：免疫挡的是工具级放开，挡不住收窄后的前缀。 */
  const commandVerb = useMemo(() => {
    const raw = pendingApproval?.arguments
    if (!raw) return null
    try {
      const obj = typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : (raw as Record<string, unknown>)
      const cmd = typeof obj.command === 'string' ? obj.command.trim() : ''
      if (!cmd) return null
      let first = cmd.split(/\s+/)[0]
      const slash = Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\'))
      if (slash >= 0) first = first.slice(slash + 1)
      if (first.toLowerCase().endsWith('.exe')) first = first.slice(0, -4)
      const verb = first.toLowerCase()
      return isSafeCommandVerb(verb) ? verb : null
    } catch {
      return null
    }
  }, [pendingApproval?.arguments])

  /** 免疫工具的工具级入口不渲染；run_command 走前缀入口（见下）。 */
  const canAllowForever = Boolean(toolName) && !RULE_IMMUNE_TOOLS.includes(toolName ?? '')

  // 提交成功后的收尾态：pendingApproval 已被 store 清掉，这里短暂停留 ~900ms，
  // 让用户看到「这个决定已被记录」，再由 useEffect 自动收起。
  if (!pendingApproval && settled) {
    return (
      <div className="motion-pop-in rounded-xl border border-border bg-card p-3.5 shadow-elevation-3">
        <div className="flex items-start gap-2.5">
          <span
            className={cn(
              'flex h-7 w-7 shrink-0 items-center justify-center rounded-full',
              settled.approved
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-muted-foreground'
            )}
          >
            {settled.approved ? (
              <IconStatusSuccess className="h-4 w-4" />
            ) : (
              <IconStatusError className="h-4 w-4" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div
              className={cn(
                'text-sm font-medium',
                settled.approved
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-muted-foreground'
              )}
            >
              {settled.action}已{settled.approved ? '允许' : '拒绝'}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {settled.note ?? '已记录本次决定'}
            </p>
          </div>
        </div>
      </div>
    )
  }

  // 审批因超时被后端自动拒绝（agent_approval_expired）：原位转为提示，
  // 不再让卡片静默消失 —— 否则用户点开对话只看得出「什么都没发生」。
  // 后端没有「重新请求授权」接口，需由模型重新发起工具调用，故引导用户继续对话。
  if (!pendingApproval && approvalExpired) {
    return (
      <div className="fade-in rounded-xl border border-border bg-card p-3.5 shadow-elevation-3">
        <div className="flex items-start gap-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
            <Clock className="h-4 w-4 text-foreground" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="font-serif text-base font-semibold text-foreground">授权已超时</span>
              <Badge variant="default" className="shrink-0">
                已自动拒绝
              </Badge>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Nova 未在有效时间内收到你的决定，本次操作已被自动拒绝。
              继续对话可让 Nova 换一种方式执行。
            </p>
          </div>
        </div>
      </div>
    )
  }

  if (!pendingApproval) return null

  return (
    <div
      className={cn(
        'fade-in rounded-xl border bg-card p-3.5 shadow-elevation-3',
        isDangerous ? 'border-destructive/40 ring-1 ring-destructive/20' : 'border-border'
      )}
    >
      {/* ── 头部：图标 + 标题 + 状态 ── */}
      <div className="flex items-start gap-2.5">
        <span
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-full',
            isDangerous
              ? 'bg-destructive/10 text-destructive'
              : 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
          )}
        >
          <ActionIcon toolName={toolName} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {/* display 位：审批卡是全应用唯一的真卡片（只用于「需要独立决策的面」），
                其标题值得有分量 —— 14px 撑不起一次授权决定。 */}
            <span className="font-serif text-base font-semibold text-foreground">需要你的授权</span>
            {isDangerous ? (
              <Badge variant="error" className="shrink-0">
                高风险
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>Nova 请求{action}</span>
            {toolName ? (
              <span className="font-mono text-[11px] text-muted-foreground/80">
                {toolName}
              </span>
            ) : null}
          </p>
        </div>
        {pendingApproval.message ? (
          <span className="hidden shrink-0 items-center gap-1 text-xs text-muted-foreground sm:flex">
            <Loader2 className="h-3 w-3 animate-spin" />
            等待中
            {pendingApproval.timeoutSeconds ? (
              <span className="text-muted-foreground/70">
                · 最多 {Math.round(pendingApproval.timeoutSeconds / 60)} 分钟
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      {/* ── 参数：等宽、可滚动，长命令不撑破卡片 ── */}
      {args.length > 0 ? (
        <div className="mt-3 overflow-hidden rounded-lg border border-border/70 bg-surface-sunken">
          <dl className="max-h-[220px] space-y-2 overflow-auto px-3 py-2.5 font-mono text-xs">
            {args.map((arg) => (
              <div key={arg.key} className="flex gap-2">
                <dt className="shrink-0 text-muted-foreground">{arg.key}</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-all text-foreground">
                  {arg.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}

      {/* 原始 message（后端把工具名和参数原样拼接的那行）刻意不渲染：
          它与上面的参数表逐字重复，且是给程序看的格式。排查时展开工具卡片即可看到同样内容。 */}

      {/* ── 操作 ── */}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {cardError ? (
          <span className="mr-auto text-xs text-destructive">{cardError}</span>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={submitting}
          leftIcon={<X className="h-3.5 w-3.5" />}
          onClick={() => void decide(false)}
        >
          拒绝
        </Button>
        {/* 「本轮内允许」：一条任务里同一个工具常要连续调十几次，逐个点允许没有意义，
            最后用户只会盲点。后端只记到本轮（跨轮规则在「设置 → 权限」里配），
            所以文案必须写清「本轮」，不能写成「永远」——那会让人以为永久生效。 */}
        <Button
          // 不能用 ghost：透明背景夹在「拒绝」（描边）与「允许」（实心）之间会读成一行纯文字，
          // 用户根本看不出它可点。三个动作是「拒绝 / 本轮内放宽 / 允许」的递进，
          // 所以给它和「拒绝」同一层级的描边，用图标（双勾）区分语义。
          variant="outline"
          size="sm"
          disabled={submitting}
          leftIcon={<CheckCheck className="h-3.5 w-3.5" />}
          onClick={() => void decide(true, 'always')}
        >
          本轮内允许
        </Button>
        {canAllowForever || commandVerb ? (
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            leftIcon={<ShieldOff className="h-3.5 w-3.5" />}
            onClick={() => void allowForever(commandVerb ?? undefined)}
          >
            {/* run_command 收窄到首词（如「不再审核 dir」）；其余工具按名字放宽 */}
            {commandVerb ? `不再审核 ${commandVerb}` : '不再审核'}
          </Button>
        ) : null}
        {/* 高风险操作里「允许」是唯一会造成不可逆后果的动作，用破坏色把它和常规确认区分开 ——
            卡片边框、图标、徽章已经是红的，按钮不跟上反而显得这条提示只是装饰。 */}
        <Button
          variant={isDangerous ? 'destructive' : 'primary'}
          size="sm"
          isLoading={submitting}
          disabled={submitting}
          leftIcon={<Check className="h-3.5 w-3.5" />}
          onClick={() => void decide(true)}
        >
          允许
        </Button>
      </div>
    </div>
  )
}

export default ApprovalCard