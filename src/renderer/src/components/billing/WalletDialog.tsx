import { useCallback, useEffect, useState } from 'react'
import { Modal, Button, Input, SectionLabel, showToast } from '@/components/ui'
import { getBalance, getLedger, createRecharge, queryRecharge } from '@/services/billing'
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

/**
 * 拆分展示用：整数部分做主视觉、小数部分降级为次一级字号。
 * 后端 DECIMAL(16,6) 可能带一长串有效小数，整段同字号会读成「计算器读数」。
 */
function splitAmount(amount: string): { negative: boolean; major: string; fraction: string } {
  const trimmed = amount.trim()
  const negative = trimmed.startsWith('-')
  const formatted = formatAmount(negative ? trimmed.slice(1) : trimmed)
  const [major, fraction = ''] = formatted.split('.')
  return { negative, major, fraction }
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
 * 内嵌子窗口 → 主进程广播 checkout-finished 后，这里**先查订单真实状态**再刷新与提示
 * （详见 handleCheckoutFinished：窗口关闭 ≠ 付款成功）。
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
  const balanceParts = balance === null ? null : splitAmount(balance)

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

  /**
   * 收银台结束后的收尾：以服务端订单状态为准，**绝不据「窗口已关闭」判定付款成功**。
   *
   * 主进程的 finished 事件对「命中回跳页」和「用户手动关窗」一视同仁，后者完全可能是
   * 付款中途放弃；而异步通知在没配 notify_url 时根本收不到。所以这里必须主动查一次
   * `/api/billing/query`（后端在 PAID 时顺带幂等结算，故这也是入账兜底），再按真实状态提示。
   */
  const handleCheckoutFinished = useCallback(
    async (outTradeNo?: string): Promise<void> => {
      if (!outTradeNo) {
        await refresh()
        return
      }
      try {
        const result = await queryRecharge(outTradeNo)
        await refresh()
        switch (result.status) {
          case 'PAID':
            showToast('success', '充值成功，余额已到账')
            break
          case 'PENDING':
            showToast('info', '订单尚未支付完成，余额未变动')
            break
          case 'CLOSED':
            showToast('warning', '订单已关闭，未产生扣款')
            break
          default:
            // UNKNOWN：查询未成功/交易不存在，宁可说不确定，也不谎报成功
            showToast('warning', '暂无法确认支付结果，请以实际到账为准')
        }
      } catch (e) {
        // 查询失败（支付未配置 / 网络异常等）：照旧刷新，但不谎报成功
        await refresh()
        showToast(
          'error',
          e instanceof ApiRequestError ? e.message : '未能确认支付结果，请稍后查看余额'
        )
      }
    },
    [refresh]
  )

  // 收银台结束（支付完成或用户关闭窗口）→ 查询真实状态后刷新并提示。
  // 订阅挂在本组件（始终挂载），面板即使收起也能在充值完成后刷新数据。
  useEffect(() => {
    const billing = window.nova?.billing
    if (!billing) return
    return billing.onCheckoutFinished((payload) => {
      void handleCheckoutFinished(payload?.outTradeNo)
    })
  }, [handleCheckoutFinished])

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
      <div className="flex flex-col gap-7">
        {/* ── 余额 / 欠款：陈述式排版，不做「卡片里的数字框」──────────────── */}
        <section className="flex flex-col gap-3">
          <SectionLabel>{hasDebt ? '账户欠款' : '账户余额'}</SectionLabel>
          <div className="flex items-baseline gap-1.5">
            {balanceParts ? (
              <>
                {balanceParts.negative ? (
                  <span
                    className={cn(
                      'text-lg font-medium leading-none',
                      hasDebt ? 'text-destructive' : 'text-foreground'
                    )}
                  >
                    −
                  </span>
                ) : null}
                <span
                  className={cn(
                    'text-sm font-medium leading-none',
                    hasDebt ? 'text-destructive' : 'text-muted-foreground'
                  )}
                >
                  {currencySymbol}
                </span>
                <span
                  className={cn(
                    'text-[30px] font-semibold leading-none tracking-tight tabular-nums',
                    hasDebt ? 'text-destructive' : 'text-foreground'
                  )}
                >
                  {balanceParts.major}
                </span>
                {balanceParts.fraction ? (
                  <span
                    className={cn(
                      'text-[15px] font-medium leading-none tabular-nums',
                      hasDebt ? 'text-destructive/80' : 'text-muted-foreground'
                    )}
                  >
                    .{balanceParts.fraction}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="text-[30px] font-semibold leading-none text-muted-foreground">
                —
              </span>
            )}
          </div>
          {hasDebt ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              上轮用量超出余额，差额已记为欠款；充值后自动补平，剩余计入余额。
            </p>
          ) : null}
        </section>

        {/* ── 充值：快捷金额收成一条分段控件，金额入口与主操作同一行 ────────── */}
        <section className="flex flex-col gap-3">
          <SectionLabel>充值</SectionLabel>
          <div className="grid grid-cols-4 gap-1 rounded-lg bg-surface-sunken p-1">
            {QUICK_AMOUNTS.map((quick) => (
              <button
                key={quick}
                type="button"
                onClick={() => setAmount(quick)}
                aria-pressed={amount === quick}
                className={cn(
                  'h-8 rounded-md text-[13px] tabular-nums transition-colors duration-fast ease-standard',
                  amount === quick
                    ? 'bg-card font-medium text-foreground shadow-elevation-1'
                    : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                )}
              >
                {currencySymbol}
                {quick}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                variant="quiet"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                inputMode="decimal"
                placeholder="自定义金额"
                className="font-mono tabular-nums"
                leftIcon={
                  currencySymbol ? (
                    <span className="font-mono text-xs leading-none">{currencySymbol}</span>
                  ) : undefined
                }
              />
            </div>
            <Button
              onClick={() => void handleRecharge()}
              isLoading={submitting}
              disabled={!amount.trim()}
            >
              充值
            </Button>
          </div>
          {error ? <span className="text-xs text-destructive">{error}</span> : null}
        </section>

        {/* ── 最近流水：平铺行 + 细分隔线，不再给每行套一层灰底卡片 ──────────── */}
        <section className="flex flex-col gap-1">
          <SectionLabel>最近流水</SectionLabel>
          {entries.length === 0 ? (
            <div className="flex items-center justify-between py-3 text-[13px] text-muted-foreground">
              <span>{loading ? '正在加载…' : '暂无流水记录'}</span>
              {loading ? null : <span className="tabular-nums">—</span>}
            </div>
          ) : (
            <ul className="flex flex-col divide-y divide-border/60">
              {entries.map((entry, i) => {
                const income = entry.type === 'RECHARGE'
                return (
                  <li
                    key={`${entry.refId}-${i}`}
                    className="flex items-center justify-between gap-4 py-2.5"
                  >
                    <div className="flex min-w-0 flex-col gap-1">
                      <span className="text-[13px] text-foreground">
                        {income ? '充值' : '扣费'}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {entry.remark || '—'}
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <span
                        className={cn(
                          'font-mono text-[13px] font-medium tabular-nums',
                          income ? 'text-green-600 dark:text-green-500' : 'text-foreground'
                        )}
                      >
                        {income ? '+' : ''}
                        {formatAmount(entry.amount)}
                      </span>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {formatTime(entry.createTime)}
                      </span>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>
    </Modal>
  )
}