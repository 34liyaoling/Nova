/**
 * 账号与计费 —— 登录 / 用户资料 / 钱包 / 用量错误码。
 *
 * <p>从 `shared/types.ts` 按域切出。判断标准：这些结构只在「认证、个人中心、
 * 钱包」三条链路里出现，和对话流的类型没有任何交集。</p>
 */

// ==================== Auth Types ====================

/**
 * 主进程安全策略拒绝执行命令时，错误文案的统一前缀。
 *
 * <p>渲染层据此区分「被策略拦下」与「命令真的执行失败」：前者是**可操作**的
 * （换命令 / 调权限 / 手动放行），应当用中性色提示；后者才用红色。</p>
 * <p>前缀放在共享层，避免两边各写一份字面量后悄悄分叉。</p>
 */
export const COMMAND_DENIED_PREFIX = '命令被拒绝'

export interface UserInfo {
  userId: number
  username: string
  userAccount: string
  email: string | null
  phone: string | null
  gender: string | null
  age: number | null
  refreshToken?: string | null
  accessToken?: string | null
}

export interface LoginRequest {
  account: string
  password: string
}

/** 邮箱验证码登录（POST /api/auth/login/email-code） */
export interface EmailCodeLoginRequest {
  email: string
  verifyCode: string
}

export interface RefreshRequest {
  refreshToken: string
}

// ==================== User Types ====================

export interface UserProfile {
  id: number
  username: string
  userAccount: string
  email: string | null
  phone: string | null
  gender: string | null
  age: number | null
  createTime: string
}

export interface UpdateProfileRequest {
  email?: string
  phone?: string
  gender?: 'male' | 'female' | 'other'
  age?: number
}

// ==================== Billing / Wallet Types ====================
//
// 「预充值 + 按量扣费」钱包。金额一律用**字符串**承载（后端即字符串返回），
// 避免 JS number 的浮点误差在展示/累加时渗出。

/** GET /api/billing/balance —— 当前用户余额。 */
export interface BalanceInfo {
  balance: string
  currency: string
}

/** 流水方向：充值入账 / 按量扣费。 */
export type LedgerType = 'RECHARGE' | 'DEDUCT'

/** 单条资金流水。扣费 amount 为负值字符串。 */
export interface LedgerEntry {
  type: LedgerType
  amount: string
  balanceAfter: string
  refId: string
  remark: string | null
  createTime: string
}

/**
 * 分页流水（GET /api/billing/ledger?page=0&size=20）。
 * 只强约束 content —— 列表渲染只依赖它；其余分页字段由后端封装决定，取不到即忽略。
 */
export interface LedgerPage {
  content: LedgerEntry[]
  totalElements?: number
  totalPages?: number
  number?: number
  size?: number
}

/** POST /api/billing/recharge —— 创建充值订单后拿到的收银台信息。 */
export interface RechargeOrder {
  outTradeNo: string
  checkoutPath: string
  amount: string
  status: string
}

/**
 * POST /api/billing/query —— 交易查询的显式状态映射。
 *
 * 只有 status==='PAID' 才算支付成功；`apiSuccess` 仅表示支付宝接口调用成功，
 * **不等于**付款成功。后端在 PAID 时会顺带幂等结算一次（未收到异步通知时的入账兜底）。
 */
export interface TradeQueryResult {
  outTradeNo: string
  status: 'PAID' | 'PENDING' | 'CLOSED' | 'UNKNOWN'
  /** 支付宝原始 trade_status，可能为空 */
  rawTradeStatus: string | null
  tradeNo: string | null
  totalAmount: string | null
  apiSuccess: boolean
  code: string | null
  subMsg: string | null
  /** 本次查询是否触发/确认了本地结算 */
  settled: boolean
}

// ==================== Error Types ====================

export interface ApiError {
  timestamp: string
  status: number
  error: string
  message: string
  path: string
}
