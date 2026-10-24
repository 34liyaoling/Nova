import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, Clock, Loader2, X } from 'lucide-react'
import { Badge, Button } from '@/components/ui'
import { showToast } from '@/components/ui'
import {
  toolActionIcon,
  IconStatusSuccess,
  IconStatusError,
} from '@/components/icons/NovaIcons'
import { useChatStore, useRun } from '@/stores/chatStore'
import { DANGEROUS_TOOLS } from '@/utils/constants'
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
  const [settled, setSettled] = useState<null | { approved: boolean; action: string }>(null)

  useEffect(() => {
    if (!settled) return
    const timer = setTimeout(() => setSettled(null), 900)
    return () => clearTimeout(timer)
  }, [settled])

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
    async (approved: boolean, remember?: 'always') => {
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
        showToast(
          approved ? 'success' : 'info',
          remember === 'always'
            ? '已允许：本轮内这个工具不再询问'
            : approved
              ? '已允许本次操作'
              : '已拒绝本次操作'
        )
        setSettled({ approved, action })
      } catch {
        showToast('error', '提交授权结果失败，请重试')
      } finally {
        setSubmitting(false)
      }
    },
    [pendingApproval, conversationId, submitApproval, action]
  )

  // 提交成功后的收尾态：pendingApproval 已被 store 清掉，这里短暂停留 ~900ms，
  // 让用户看到「这个决定已被记录」，再由 useEffect 自动收起。
  if (!pendingApproval && settled) {
    return (
      <div className="motion-pop-in rounded-xl border border-border bg-card p-3.5 shadow-elevation-1">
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
              已记录本次决定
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
      <div className="fade-in rounded-xl border border-border bg-card p-3.5 shadow-elevation-1">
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
        'fade-in rounded-xl border bg-card p-3.5 shadow-elevation-1',
        isDangerous ? 'border-destructive/40' : 'border-border'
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

      {pendingApproval.message ? (
        <p className="mt-2 text-xs text-muted-foreground">{pendingApproval.message}</p>
      ) : null}

      {/* ── 操作 ── */}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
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
          variant="ghost"
          size="sm"
          disabled={submitting}
          onClick={() => void decide(true, 'always')}
        >
          本轮内允许
        </Button>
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