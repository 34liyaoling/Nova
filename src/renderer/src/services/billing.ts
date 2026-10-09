import { API_BASE_URL } from '@/utils/constants'
import type { BalanceInfo, LedgerPage, RechargeOrder } from '@shared/types'
import { apiGet, apiPost } from './api'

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
 */
export async function getLedger(page = 0, size = 20): Promise<LedgerPage> {
  const params = new URLSearchParams({ page: String(page), size: String(size) })
  return apiGet<LedgerPage>(`${API_BASE_URL}/billing/ledger?${params.toString()}`)
}

/**
 * POST /api/billing/recharge
 * 以字符串金额创建充值订单，返回内嵌收银台所需的 checkoutPath。
 */
export async function createRecharge(amount: string): Promise<RechargeOrder> {
  return apiPost<RechargeOrder>(`${API_BASE_URL}/billing/recharge`, { amount })
}