import { useCallback, useEffect, useState } from 'react'
import { Modal, Button, Input, showToast } from '@/components/ui'
import { getBalance, getLedger, createRecharge } from '@/services/billing'
import { ApiRequestError } from '@/services/api'
import type { LedgerEntry } from '@shared/types'
import { cn } from '@/utils/cn'

/** 快捷充值金额（字符串，直接作为请求体金额）。 */
const QUICK_AMOUNTS = ['10', '50', '100', '200'] as const

/**
 * 金额字符串 → 千分位展示（并去掉小数尾部无意义的 0）。
 * 纯字符串处理，绝不 parseFloat —— 金额在系统里始终是字符串，浮点运算会引入误差。
 * 后端按 DECIMAL(16,6) 返回 6 位小数，直接展示会出现 "50.000000" / "0.070000"，故裁掉尾部 0。
 */
function formatAmount(amount: string): string {
  const trimmed = amount.trim()
  if (!trimmed) return ''
  const negative = trimmed.startsWith('-')
  const unsigned = negative ? trimmed.slice(1) : trimmed
  const [intPart, decPart] = unsigned.split('.')
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const decimals = decPart !== undefined ? decPart.replace(/0+$/, '') : ''
  const body = decimals ? `${grouped}.${decimals}` : grouped
  return negative ? `-${body}` : body
}

/** 余额为负 = 欠款（欠款口径见后端：允许扣成负余额，充值后自然补平）。 */
function isDebtBalance(balance: string | null): boolean {
  return balance !== null && balance.trim().startsWith('-')
}

/** 时间展示；解析异常回落「—」。 */
function formatTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

export interface WalletDialogProps {
  isOpen: boolean
  onClose: () => void
}

/**
 * 钱包面板：余额 + 最近流水 + 充值入口。
 *
 * 充值走「应用内收银台」：createRecharge 拿订单 → preload billing.openCheckout 打开
 * 内嵌子窗口 → 完成后主进程广播 checkout-finished，这里据此刷新余额/流水并 Toast。
 */
export function WalletDialog({ isOpen, onClose }: WalletDialogProps) {
  const [balance, setBalance] = useState<string | null>(null)
  const [currency, setCurrency] = useState('CNY')
  const [entries, setEntries] = useState<LedgerEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [amount, setAmount] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const currencySymbol = currency === 'CNY' ? '¥' : ''
  /** 余额为负即处于欠款状态：换标题、换配色并给出说明，避免用户把「-0.07」误读成异常。 */
  const hasDebt = isDebtBalance(balance)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [bal, ledger] = await Promise.all([getBalance(), getLedger(0, 20)])
      setBalance(bal.balance)
      setCurrency(bal.currency)
      setEntries(ledger.content ?? [])
    } catch {
      // 拉取失败不打断主流程：余额/列表回落为「—」。
      setEntries([])
    } finally {
      setLoading(false)
    }
  }, [])

  // 打开时刷新一次。
  useEffect(() => {
    if (isOpen) void refresh()
  }, [isOpen, refresh])

  // 收银台结束（支付完成或用户关闭窗口）→ 重新拉取余额与流水并 Toast 反馈。
  // 订阅挂在本组件（始终挂载），面板即使收起也能在充值完成后刷新数据。
  useEffect(() => {
    const billing = window.nova?.billing
    if (!billing) return
    return billing.onCheckoutFinished(() => {
      void refresh()
      showToast('success', '充值已完成，余额已更新')
    })
  }, [refresh])

  const handleRecharge = async () => {
    const value = amount.trim()
    if (!value || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const order = await createRecharge(value)
      const billing = window.nova?.billing
      if (!billing) {
        setError('当前环境不支持打开收银台')
        return
      }
      await billing.openCheckout(order.checkoutPath, order.outTradeNo)
      // 窗口已打开即清空输入；结果由 checkout-finished 事件回推。
      setAmount('')
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : '发起充值失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="lg" title="钱包">
      <div className="flex flex-col gap-6">
        {/* ── 余额 / 欠款 ──────────────────────────────────────────────── */}
        <div className="flex flex-col gap-1.5 rounded-xl bg-surface-sunken px-5 py-4">
          <span className="text-xs text-muted-foreground">{hasDebt ? '账户欠款' : '账户余额'}</span>
          <span
            className={cn(
              'font-mono text-3xl font-semibold tracking-tight',
              hasDebt ? 'text-destructive' : 'text-foreground'
            )}
          >
            {balance === null
              ? '—'
              : `${currencySymbol} ${formatAmount(hasDebt ? balance.trim().slice(1) : balance)}`}
          </span>
          {hasDebt ? (
            <span className="text-xs text-muted-foreground">
              上轮用量超出余额，差额已记为欠款；充值后自动补平，剩余计入余额。
            </span>
          ) : null}
        </div>

        {/* ── 充值 ─────────────────────────────────────────────────────── */}
        <div className="flex flex-col gap-3">
          <span className="text-[13px] font-medium text-foreground">充值</span>
          <div className="flex flex-wrap gap-2">
            {QUICK_AMOUNTS.map((quick) => (
              <button
                key={quick}
                type="button"
                onClick={() => setAmount(quick)}
                className={cn(
                  'rounded-lg border border-border bg-card px-3 py-1.5 text-[13px] text-foreground shadow-elevation-1',
                  'transition-colors duration-fast ease-standard hover:border-primary/40 hover:bg-accent/50',
                  amount === quick && 'border-primary/60 bg-accent text-accent-foreground'
                )}
              >
                {currencySymbol} {quick}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                inputMode="decimal"
                placeholder="自定义金额"
              />
            </div>
            <Button
              onClick={() => void handleRecharge()}
              isLoading={submitting}
              disabled={!amount.trim()}
            >
              去充值
            </Button>
          </div>
          {error ? <span className="text-xs text-destructive">{error}</span> : null}
        </div>

        {/* ── 最近流水 ─────────────────────────────────────────────────── */}
        <div className="flex flex-col gap-2.5">
          <span className="text-[13px] font-medium text-foreground">最近流水</span>
          {entries.length === 0 ? (
            <span className="py-6 text-center text-[13px] text-muted-foreground">
              {loading ? '正在加载…' : '—'}
            </span>
          ) : (
            <ul className="flex flex-col gap-2">
              {entries.map((entry, i) => {
                const income = entry.type === 'RECHARGE'
                return (
                  <li
                    key={`${entry.refId}-${i}`}
                    className="flex items-center justify-between gap-3 rounded-lg bg-surface-sunken px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-[13px] text-foreground">
                        {income ? '充值' : '扣费'}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {entry.remark || '—'}
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-0.5">
                      <span
                        className={cn(
                          'font-mono text-[13px] font-medium',
                          income ? 'text-green-600 dark:text-green-500' : 'text-foreground'
                        )}
                      >
                        {income ? '+' : ''}
                        {formatAmount(entry.amount)}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {formatTime(entry.createTime)}
                      </span>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  )
}