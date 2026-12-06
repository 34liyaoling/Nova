import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Clock, ShieldAlert } from 'lucide-react'
import { Button, Badge, showToast } from '@/components/ui'
import { IconStatusSuccess, IconStatusError } from '@/components/icons/NovaIcons'
import type { SandboxConfirmRequest, SandboxOpKind } from '@shared/types'

/**
 * 越界 / 不可校验操作的确认框（应用内）。
 *
 * <p><b>它替换了什么</b>：原来是主进程的 `dialog.showMessageBox`。原生框有两个
 * 治不好的毛病：模态阻塞（用户离开就永久挂住）、以及超时后**关不掉** —— 只能靠
 * `Promise.race` 在代码里先判取消，框继续留在屏幕上，用户再点「允许」毫无效果。</p>
 *
 * <p><b>为什么是列表而不是单个</b>：多会话并行时可能同时有多个越界确认（A 会话在读
 * 工作目录外的日志、B 会话在执行命令）。早期主进程用全局串行队列，B 要等 A 结束才被
 * 展示，表现为「另一个任务莫名卡死」。现在每个请求独立计时，这里把它们一起列出来，
 * 各自有倒计时和按钮。</p>
 *
 * <p><b>倒计时的归属</b>：真正的超时判定在**主进程**，到点会发 `sandbox:confirm-close`
 * 让这里收起。所以倒计时只负责展示，**不自行关闭** —— 否则会出现
 * 「界面已收起、主进程还在等」的错位。</p>
 *
 * <p><b>关闭 = 全部拒绝</b>：ESC、右上角 × 都会拒绝当前所有待确认。
 * 授权不该有「关掉就等于默认同意」的路径。</p>
 */

const KIND_LABEL: Record<SandboxOpKind, string> = {
  read: '读取',
  write: '写入',
  command: '执行命令'
}

interface PendingItem {
  req: SandboxConfirmRequest
  /** 本地收到时刻：用它反推剩余，避免依赖 setInterval 的累积漂移。 */
  receivedAt: number
}

function ConfirmCard({
  item,
  now,
  busy,
  onDecide
}: {
  item: PendingItem
  now: number
  busy: boolean
  onDecide: (item: PendingItem, approved: boolean) => void
}): JSX.Element {
  const { req, receivedAt } = item
  const isEscape = req.reason === 'escape'
  const remainingMs = Math.max(0, req.timeoutMs - (now - receivedAt))
  const seconds = Math.ceil(remainingMs / 1000)
  const grantText = req.grantKinds.map((k) => KIND_LABEL[k]).join('、')

  // 按操作类型分组：读取 / 写入 / 命令混在一行会看不出放行了什么
  const groups = new Map<SandboxOpKind, string[]>()
  for (const t of req.targets) {
    const list = groups.get(t.kind) ?? []
    list.push(t.target)
    groups.set(t.kind, list)
  }

  return (
    <div className="rounded-lg border border-border bg-card p-3.5 shadow-elevation-3">
      <div className="flex items-start gap-2.5">
        <span
          className={
            isEscape
              ? 'flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive'
              : 'flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-500/10 text-amber-600'
          }
        >
          {isEscape ? <ShieldAlert className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-foreground">
            {isEscape ? 'AI 请求访问工作目录之外' : '这条命令无法静态校验'}
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            {isEscape
              ? '下面的路径在工作目录之外。允许后 AI 会按所列类型访问它们。'
              : '命令含变量展开或内联脚本，工具无法确认它只访问工作目录内的文件。请自行判断路径是否可信。'}
          </p>
          {req.note ? (
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground/80">{req.note}</p>
          ) : null}
          {req.workspace ? (
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground/70">
              当前工作目录：<span className="font-mono">{req.workspace}</span>
            </p>
          ) : null}
        </div>
      </div>

      <div className="mt-2.5 overflow-hidden rounded-lg border border-border/70 bg-surface-sunken">
        <dl className="max-h-[160px] space-y-1.5 overflow-auto px-3 py-2 font-mono text-xs">
          {Array.from(groups.entries()).map(([kind, targets]) =>
            targets.map((target) => (
              <div key={`${kind}:${target}`} className="flex gap-2">
                <dt className="shrink-0 text-muted-foreground">{KIND_LABEL[kind]}</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-all text-foreground">{target}</dd>
              </div>
            ))
          )}
        </dl>
      </div>

      {isEscape && grantText ? (
        <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
          允许后本次立即生效。是否把这些路径<strong className="font-medium text-foreground">所在目录</strong>
          的「{grantText}」记成以后不再询问，会再弹一次系统确认；只有在那里点「记住」才长期生效。
          其他类型仍会单独确认，可在「设置 → 权限」里随时撤销。
        </p>
      ) : (
        <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
          本次允许只对上面这条命令生效，本会话内同一目标不再重复询问。
        </p>
      )}

      <div className="mt-2.5 flex items-center justify-between gap-3">
        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Clock className="h-3.5 w-3.5" />
          {seconds > 0 ? (
            <>
              <Badge variant="default" className="tabular-nums">
                {seconds}s
              </Badge>
              后自动取消
            </>
          ) : (
            '正在超时取消…'
          )}
        </span>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onDecide(item, false)}
          >
            拒绝
          </Button>
          <Button
            variant={isEscape ? 'destructive' : 'primary'}
            size="sm"
            isLoading={busy}
            disabled={busy}
            onClick={() => onDecide(item, true)}
          >
            允许
          </Button>
        </div>
      </div>
    </div>
  )
}

export function SandboxConfirmDialog(): JSX.Element | null {
  const [items, setItems] = useState<PendingItem[]>([])
  const [now, setNow] = useState(() => Date.now())
  const [busyId, setBusyId] = useState<string | null>(null)
  // 决定后的原地反馈：卡片一消失就什么都不剩的话，用户只是看到"它没了"。
  // 这条和审批卡一样留在原位，不走右上角 toast —— 视线还在刚才点的地方。
  const [settled, setSettled] = useState<null | { approved: boolean; label: string }>(null)

  useEffect(() => {
    if (!settled) return
    const timer = setTimeout(() => setSettled(null), 1600)
    return () => clearTimeout(timer)
  }, [settled])

  useEffect(() => {
    const api = window.nova
    if (!api?.onSandboxConfirm) return
    const offRequest = api.onSandboxConfirm((req) => {
      setItems((cur) => {
        // 同一 id 重复到达（理论上不该有）不叠加，避免两张一模一样的卡
        if (cur.some((i) => i.req.id === req.id)) return cur
        return [...cur, { req, receivedAt: Date.now() }]
      })
    })
    const offClose = api.onSandboxConfirmClose?.((payload) => {
      // 主进程单方面结束（超时 / 窗口关闭）：只移除对应那条
      setItems((cur) => cur.filter((i) => i.req.id !== payload.id))
    })
    return () => {
      offRequest()
      offClose?.()
    }
  }, [])

  // 一个 interval 驱动全部卡片的倒计时：N 张卡也只占一个定时器
  useEffect(() => {
    if (items.length === 0) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [items.length])

  const decide = useCallback(async (item: PendingItem, approved: boolean): Promise<void> => {
    setBusyId(item.req.id)
    try {
      const res = await window.nova.replySandboxConfirm?.(item.req.id, approved)
      if (res && res.expired) {
        // 主进程已按超时判拒：不能显示「已允许」，否则用户以为授权生效了
        showToast('info', '这次确认已超时，操作已按取消处理')
      } else {
        setSettled({
          approved,
          label: item.req.reason === 'escape' ? '越界访问' : '命令执行'
        })
      }
    } catch {
      showToast('error', '提交确认失败，请重试')
    } finally {
      setItems((cur) => cur.filter((i) => i.req.id !== item.req.id))
      setBusyId(null)
    }
  }, [])

  /** 关闭 = 拒绝全部：不留「关了但主进程还在等」的悬挂。 */
  const rejectAll = useCallback((): void => {
    for (const item of items) void decide(item, false)
  }, [items, decide])

  if (items.length === 0 && !settled) return null

  // 内联渲染，不再是居中弹窗。
  //
  // 为什么改：越界确认是"某条命令要越界"的附属物，它天然属于对话流——
  // 弹窗会遮住上下文（用户要确认的正是"这条命令要碰哪个文件"），而且和聊天区里
  // 已有的审批卡是两套视觉语言。现在它跟审批卡一样贴着输入框上方出现，一行一卡，
  // 不影响其他操作，也不需要额外的"关掉窗口"动作。
  // 定位与宽度交给外层浮层容器（ChatView 里那层 absolute），这里只管内容。
  return (
    <div className="space-y-2">
      {items.length > 1 ? (
        <div className="flex items-center justify-between">
          <span className="text-[11px] text-muted-foreground">需要你确认（{items.length} 项）</span>
          <Button variant="ghost" size="sm" onClick={rejectAll}>
            全部拒绝
          </Button>
        </div>
      ) : null}
      {items.map((item) => (
        <ConfirmCard
          key={item.req.id}
          item={item}
          now={now}
          busy={busyId === item.req.id}
          onDecide={decide}
        />
      ))}
      {settled ? (
        <div className="motion-pop-in flex items-center gap-2.5 rounded-lg border border-border bg-card px-3.5 py-2.5 shadow-elevation-3">
          <span
            className={
              settled.approved
                ? 'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-emerald-600 dark:text-emerald-400'
                : 'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground'
            }
          >
            {settled.approved ? (
              <IconStatusSuccess className="h-3.5 w-3.5" />
            ) : (
              <IconStatusError className="h-3.5 w-3.5" />
            )}
          </span>
          <span
            className={
              settled.approved
                ? 'text-[13px] text-emerald-600 dark:text-emerald-400'
                : 'text-[13px] text-muted-foreground'
            }
          >
            {settled.label}已{settled.approved ? '允许' : '拒绝'}
          </span>
        </div>
      ) : null}
    </div>
  )
}

export default SandboxConfirmDialog
