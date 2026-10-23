import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Clock, ShieldAlert } from 'lucide-react'
import { Modal, Button, Badge, showToast } from '@/components/ui'
import type { SandboxConfirmRequest, SandboxOpKind } from '@shared/types'

/**
 * 越界 / 不可校验操作的确认框（应用内）。
 *
 * <p><b>它替换了什么</b>：原来是主进程的 `dialog.showMessageBox`。原生框有两个
 * 治不好的毛病：模态阻塞（用户离开就永久挂住）、以及超时后**关不掉** —— 只能靠
 * `Promise.race` 在代码里先判取消，框继续留在屏幕上，用户再点「允许」毫无效果。</p>
 *
 * <p><b>倒计时的归属</b>：真正的超时判定在**主进程**（它持有授权状态），到点会
 * 发 `sandbox:confirm-close` 让这里收起。所以本组件的倒计时只负责展示，**不自行
 * 关闭** —— 否则会出现「界面已收起、主进程还在等」的错位，用户以为自己在超时后
 * 做的决定仍然有效。</p>
 *
 * <p><b>关闭 = 拒绝</b>：遮罩点击、ESC、右上角 × 全部走拒绝分支。授权不该有
 * 「关掉就等于默认同意」的路径。</p>
 */

const KIND_LABEL: Record<SandboxOpKind, string> = {
  read: '读取',
  write: '写入',
  command: '执行命令'
}

export function SandboxConfirmDialog(): JSX.Element | null {
  const [req, setReq] = useState<SandboxConfirmRequest | null>(null)
  const [remainingMs, setRemainingMs] = useState(0)
  const [busy, setBusy] = useState(false)
  /** 收到请求的本地时刻：用它反推剩余，避免 setInterval 漂移。 */
  const receivedAt = useRef(0)

  useEffect(() => {
    const api = window.nova
    if (!api?.onSandboxConfirm) return
    const offRequest = api.onSandboxConfirm((r) => {
      receivedAt.current = Date.now()
      setRemainingMs(r.timeoutMs)
      setBusy(false)
      setReq(r)
    })
    const offClose = api.onSandboxConfirmClose?.((payload) => {
      // 只收起对应的那一条：万一主进程取消的是排队中的请求，不能误关当前这条。
      setReq((cur) => (cur && cur.id === payload.id ? null : cur))
    })
    return () => {
      offRequest()
      offClose?.()
    }
  }, [])

  // 展示用倒计时：1s 一跳，到 0 就停（真正的收起由主进程的 close 事件驱动）。
  useEffect(() => {
    if (!req) return
    const tick = (): void => {
      const left = Math.max(0, req.timeoutMs - (Date.now() - receivedAt.current))
      setRemainingMs(left)
    }
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [req])

  const decide = useCallback(
    async (approved: boolean): Promise<void> => {
      if (!req || busy) return
      setBusy(true)
      try {
        const res = await window.nova.replySandboxConfirm?.(req.id, approved)
        if (res && res.expired) {
          // 主进程已按超时判拒：不要显示「已允许」，否则用户以为授权生效了。
          showToast('info', '这次确认已超时，操作已按取消处理')
        }
        setReq(null)
      } catch {
        showToast('error', '提交确认失败，请重试')
      } finally {
        setBusy(false)
      }
    },
    [req, busy]
  )

  const seconds = Math.ceil(remainingMs / 1000)
  const groups = useMemo(() => {
    if (!req) return []
    const map = new Map<SandboxOpKind, string[]>()
    for (const t of req.targets) {
      const list = map.get(t.kind) ?? []
      list.push(t.target)
      map.set(t.kind, list)
    }
    return Array.from(map.entries())
  }, [req])

  if (!req) return null

  const isEscape = req.reason === 'escape'
  const title = isEscape ? 'AI 请求访问工作目录之外' : '这条命令无法静态校验'
  const grantText = req.grantKinds.map((k) => KIND_LABEL[k]).join('、')

  return (
    <Modal
      isOpen
      onClose={() => void decide(false)}
      title={title}
      size="md"
      closeOnOverlayClick={false}
    >
      <div className="space-y-4">
        <div className="flex items-start gap-2.5">
          <span
            className={
              isEscape
                ? 'flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive'
                : 'flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-500/10 text-amber-600'
            }
          >
            {isEscape ? (
              <ShieldAlert className="h-4 w-4" />
            ) : (
              <AlertTriangle className="h-4 w-4" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[13px] leading-relaxed text-foreground">
              {isEscape
                ? '下面的路径在工作目录之外。允许后 AI 会按所列类型访问它们。'
                : '这条命令含有变量展开或内联脚本，工具无法确认它只访问工作目录内的文件。请自行判断上面出现的路径是否可信。'}
            </p>
            {req.note ? (
              <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">{req.note}</p>
            ) : null}
          </div>
        </div>

        <div className="overflow-hidden rounded-lg border border-border/70 bg-surface-sunken">
          <dl className="max-h-[220px] space-y-2 overflow-auto px-3 py-2.5 font-mono text-xs">
            {groups.map(([kind, targets]) =>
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
          <div className="rounded-lg bg-muted/60 px-3 py-2 text-[12px] leading-relaxed text-muted-foreground">
            允许后，对该路径的「{grantText}」不再询问；其他类型仍会单独确认。
            可在「设置 → 权限 → 已记住的授权」里随时撤销。
          </div>
        ) : (
          <p className="text-[12px] leading-relaxed text-muted-foreground">
            本次允许只对上面这条命令生效，本会话内同一目标不再重复询问。
          </p>
        )}

        <div className="flex items-center justify-between gap-3">
          <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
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
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void decide(false)}>
              拒绝
            </Button>
            <Button
              variant={isEscape ? 'destructive' : 'primary'}
              size="sm"
              isLoading={busy}
              disabled={busy}
              onClick={() => void decide(true)}
            >
              允许
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

export default SandboxConfirmDialog
