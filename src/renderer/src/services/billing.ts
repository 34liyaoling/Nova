import { API_BASE_URL } from '@/utils/constants'
import type {
  BalanceInfo,
  LedgerPage,
  RechargeOrder,
  TradeQueryResult
} from '@shared/types'
import { apiFetch, apiGet, apiPost } from './api'

/**
 * GET /api/billing/balance
 * 当前用户余额。金额为字符串（后端即字符串返回，避免浮点误差）。
 */
export async function getBalance(): Promise<BalanceInfo> {
  return apiGet<BalanceInfo>(`${API_BASE_URL}/billing/balance`)
}

/**
 * GET /api/billing/ledger?page=0&size=20
 * 分页资金流水，最新的在前。
 *
 * 后端返回结构为 `{ items, page, size, total, totalPages }`（LedgerPageResponse），
 * 这里统一适配成组件使用的 `{ content, ... }` 形状，避免钱包面板因字段名不一致始终显示空态。
 */
export async function getLedger(page = 0, size = 20): Promise<LedgerPage> {
  const params = new URLSearchParams({ page: String(page), size: String(size) })
  const raw = await apiGet<{
    items?: LedgerPage['content']
    page?: number
    size?: number
    total?: number
    totalPages?: number
  }>(`${API_BASE_URL}/billing/ledger?${params.toString()}`)
  return {
    content: raw.items ?? [],
    totalElements: raw.total,
    totalPages: raw.totalPages,
    number: raw.page,
    size: raw.size
  }
}

/**
 * POST /api/billing/recharge
 * 以字符串金额创建充值订单，返回内嵌收银台所需的 checkoutPath。
 */
export async function createRecharge(amount: string): Promise<RechargeOrder> {
  return apiPost<RechargeOrder>(`${API_BASE_URL}/billing/recharge`, { amount })
}

/**
 * POST /api/billing/query —— 以支付宝交易查询的结果判定是否真的到账。
 *
 * **判定支付的唯一可信来源**：收银台窗口关闭不代表付款成功（用户可能中途放弃），
 * 异步通知在没配 notify_url 时又收不到，所以界面必须主动查一次。
 * 后端在结果为 PAID 时会顺带幂等结算，因此这里同时是「没收到通知也能入账」的兜底。
 *
 * 注意：后端是 `@RequestParam("outTradeNo")`，必须发 form-urlencoded，不能发 JSON。
 */
export async function queryRecharge(outTradeNo: string): Promise<TradeQueryResult> {
  const form = new URLSearchParams({ outTradeNo })
  return apiFetch<TradeQueryResult>(`${API_BASE_URL}/billing/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  })
}