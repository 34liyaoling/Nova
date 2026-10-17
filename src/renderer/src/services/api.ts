import { API_BASE_URL } from '@/utils/constants'
import type { UserInfo, RefreshRequest, ApiError } from '@shared/types'
import { getAccessToken, getRefreshToken, getAuthGeneration, updateTokensIfCurrent, clearTokens } from './tokenStore'

// ---------------------------------------------------------------------------
// Token refresh state — a shared promise so that concurrent 401s only
// trigger ONE refresh request at a time.
// ---------------------------------------------------------------------------

let refreshFlight: { generation: number; promise: Promise<string | null> } | null = null

/**
 * Attempt to refresh the JWT by calling POST /api/auth/refresh and swap in the
 * new access token (Bearer header on the next retry). Returns the new refresh
 * token on success, or `null` on failure. Concurrent callers share the same
 * in-flight promise.
 */
export function doRefresh(): Promise<string | null> {
  const generation = getAuthGeneration()
  if (refreshFlight?.generation === generation) return refreshFlight.promise
  // 在任何 await 前登记 promise，读取凭证也属于单飞范围。
  const promise = Promise.resolve().then(async (): Promise<string | null> => {
    try {
      const token = await getRefreshToken()
      if (!token || generation !== getAuthGeneration()) return null
      const response = await fetch(`${API_BASE_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: token } satisfies RefreshRequest),
        signal: AbortSignal.timeout(30000)
      })
      if (!response.ok) return null

      const data: UserInfo = await response.json()
      if (data.refreshToken && data.accessToken) {
        const applied = await updateTokensIfCurrent(generation, token, data.accessToken, data.refreshToken)
        return applied ? data.refreshToken : null
      }
      return null
    } catch {
      return null
    } finally {
      if (refreshFlight?.promise === promise) refreshFlight = null
    }
  })
  refreshFlight = { generation, promise }
  return promise
}

/**
 * 清理认证状态并广播登出。
 *
 * `expired` 用来区分两种「变回未登录」：
 *  - true ：本来持有 refreshToken，但刷新失败了（满 7 天没用过 / 服务端换了
 *           JWT_SECRET / 令牌被拉黑）—— 这是真正的「会话过期」，额外广播
 *           `auth:session-expired`，供界面自动弹出登录框；
 *  - false：本来就没有 refreshToken（从未登录，或用户自己点了退出登录）——
 *           只广播 `auth:logout`，不弹窗打扰。
 */
function dispatchAuthLogout(expired = false): void {
  void clearTokens()
  if (expired) window.dispatchEvent(new CustomEvent('auth:session-expired'))
  window.dispatchEvent(new CustomEvent('auth:logout'))
}

export { dispatchAuthLogout }

// ---------------------------------------------------------------------------
// 共用续期核心（apiFetch 与 streamSSE 唯一来源）
// ---------------------------------------------------------------------------

/** 续期核心的结果：ok=true 表示拿到新令牌、调用方应重试一次原请求。 */
export interface AuthRetryOutcome {
  ok: boolean
  /** true 表示「本来持有 refreshToken 但刷新失败」= 真正的会话过期（核心已广播 auth:session-expired）。 */
  expired: boolean
}

/**
 * 401/403 时的**共用续期核心**：刷新一次令牌；失败即按「是否本来持有 refreshToken」广播登出。
 *
 * 普通请求（`apiFetch`）与流式请求（`streamSSE`）都必须走这里 ——
 * 两边各写一份必然漂移（历史上 SSE 侧就漏了「过期弹窗」分支）。
 *
 * 返回值：`ok=true` → 调用方带上新令牌重试一次；`ok=false` → 已登出，调用方直接失败。
 */
export async function refreshOnceForAuthRetry(failedAccessToken?: string | null): Promise<AuthRetryOutcome> {
  const generation = getAuthGeneration()
  if (failedAccessToken !== undefined) {
    const current = await getAccessToken()
    if (generation !== getAuthGeneration()) return { ok: false, expired: false }
    if (current && current !== failedAccessToken) return { ok: true, expired: false }
  }
  // 刷新之前先看一眼有没有 refreshToken：有 → 刷新失败即「会话过期」；
  // 没有 → 只是未登录。两者都清 token，但只有前者额外广播过期事件。
  const hadRefreshToken = (await getRefreshToken()) !== null
  if (generation !== getAuthGeneration()) return { ok: false, expired: false }
  const newToken = await doRefresh()
  if (generation !== getAuthGeneration()) return { ok: false, expired: false }
  if (newToken !== null) {
    return { ok: true, expired: false }
  }
  dispatchAuthLogout(hadRefreshToken)
  return { ok: false, expired: hadRefreshToken }
}

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

/**
 * Thrown when an API request fails. Carries the HTTP status code and
 * optionally the parsed `ApiError` body returned by the backend.
 */
export class ApiRequestError extends Error {
  status: number
  apiError?: ApiError

  constructor(status: number, message: string, apiError?: ApiError) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
    this.apiError = apiError
  }
}

/** 判断错误是否由 AbortSignal 中断引起（超时或手动取消）。不同运行时 name 为
 *  `AbortError` 或 `TimeoutError`，这里统一识别。 */
function isAbortError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name
  return name === 'AbortError' || name === 'TimeoutError'
}

/**
 * 给「数据加载失败态」用的可读文案（与「未登录」严格区分）。
 * 拿不到具体信息时回落到 fallback。
 */
export function describeLoadError(
  err: unknown,
  fallback = '加载失败，请稍后重试'
): string {
  if (err instanceof ApiRequestError) {
    return err.status === 0 ? '网络连接超时，请检查网络后重试' : err.message || fallback
  }
  if (err instanceof Error) {
    if (/failed to fetch|networkerror|load failed/i.test(err.message)) {
      return '网络不可用，请检查网络连接后重试'
    }
    return err.message || fallback
  }
  return fallback
}

// ---------------------------------------------------------------------------
// Core fetch wrapper
// ---------------------------------------------------------------------------

export interface ApiFetchOptions extends RequestInit {
  /** Skip the automatic 401 → refresh → retry logic (used by auth endpoints). */
  skipRefresh?: boolean
  /** Return the raw response text instead of parsed JSON. */
  textResponse?: boolean
  /** Hard timeout in ms. Aborts the request after this many ms so a
   *  hung backend call can never leave the UI stuck (e.g. approval submit). */
  timeoutMs?: number
}

/** 未显式指定 timeoutMs 时的默认请求超时。避免卡死的后端调用让 UI 无限挂起。传 0 可禁用。 */
const DEFAULT_TIMEOUT_MS = 30000

/**
 * Wraps `fetch` with credentials, JSON content-type, and automatic
 * 401 token-refresh-and-retry logic.
 *
 * - Always sends `Authorization: Bearer <accessToken>` from the token store.
 * - Sets `Content-Type: application/json` when a body is present.
 * - On 401 (and when `skipRefresh` is false): refreshes the token once,
 *   retries the original request, and if still 401 dispatches `auth:logout`.
 * - Parses the response as JSON (or text when `textResponse` is true).
 */
export async function apiFetch<T>(
  path: string,
  options: ApiFetchOptions = {}
): Promise<T> {
  const requestGeneration = getAuthGeneration()
  let requestAccessToken: string | null = null
  const { skipRefresh, textResponse, timeoutMs, headers: customHeaders, ...rest } = options

  // 未显式指定 timeoutMs 时套用默认超时；显式传 0 表示禁用超时（沿用 rest.signal）。
  const effectiveTimeoutMs = timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : timeoutMs

  const baseHeaders = new Headers(customHeaders)
  if (!baseHeaders.has('Content-Type') && rest.body) {
    baseHeaders.set('Content-Type', 'application/json')
  }

  const executeFetch = async (): Promise<Response> => {
    // 每次请求都重取 access token 并附加 Authorization: Bearer，保证 refresh 后重试能带上新 token
    const headers = new Headers(baseHeaders)
    const accessToken = await getAccessToken()
    if (requestGeneration !== getAuthGeneration()) throw new ApiRequestError(401, '登录状态已改变')
    requestAccessToken = accessToken
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
    const signal =
      effectiveTimeoutMs > 0
        ? AbortSignal.any([
            AbortSignal.timeout(effectiveTimeoutMs),
            ...(rest.signal ? [rest.signal] : [])
          ])
        : rest.signal
    return fetch(path, { ...rest, signal, headers })
  }

  // 把 fetch 的 abort 区分成「超时」与「调用方主动取消」：
  // 调用方 signal 已 aborted → 原样抛出；否则视为超时 → 转换成可读的 ApiRequestError。
  const runFetch = async (): Promise<Response> => {
    try {
      return await executeFetch()
    } catch (err) {
      if (isAbortError(err) && !rest.signal?.aborted) {
        throw new ApiRequestError(0, '请求超时，请稍后重试')
      }
      throw err
    }
  }

  let response = await runFetch()
  const assertCurrentAccount = (): void => {
    if (requestGeneration !== getAuthGeneration()) throw new ApiRequestError(401, '登录状态已改变')
  }
  assertCurrentAccount()

  // ---- 401 / 403 handling: refresh once, then retry ---------------------
  // The backend inconsistently returns 401 for auth endpoints and 403 for
  // other endpoints when the session is missing or expired.  We treat both
  // status codes as potential auth failures and attempt a token refresh.
  if ((response.status === 401 || response.status === 403) && !skipRefresh) {
    // 续期核心（与 streamSSE 同一份）：刷新一次 → 失败即按是否持有 refreshToken 广播登出
    if (requestGeneration !== getAuthGeneration()) throw new ApiRequestError(401, '登录状态已改变')
    const refreshed = await refreshOnceForAuthRetry(requestAccessToken)
    if (refreshed.ok) {
      // Retry the original request with the refreshed cookie
      response = await runFetch()
      if (response.status === 401 || response.status === 403) {
        // Still unauthorized after refresh — no more retries (prevent loops)
        if (requestGeneration === getAuthGeneration()) dispatchAuthLogout(true)
        throw new ApiRequestError(
          response.status,
          'Authentication failed after token refresh'
        )
      }
    } else {
      throw new ApiRequestError(401, 'Session expired, please log in again')
    }
  }

  // ---- Non-OK responses ------------------------------------------------
  if (!response.ok) {
    let message = `Request failed: ${response.statusText || response.status}`
    let apiError: ApiError | undefined
    const rawBody = await response.text().catch(() => '')
    assertCurrentAccount()
    if (rawBody) {
      try {
        apiError = JSON.parse(rawBody) as ApiError
      } catch {
        // 非 JSON：可能是后端返回的纯文本错误（如「验证码已过期」），直接作为 message
        apiError = { message: rawBody.trim() } as ApiError
      }
    }
    const err = apiError
    const errMessage = err && (err.message as unknown)
    if (typeof errMessage === 'string' && errMessage) {
      message = errMessage
    } else if (errMessage && typeof errMessage === 'object') {
      // message 是对象（常见于字段校验错误，形如 {password: "...", verifyCode: "..."}）
      message = Object.values(errMessage as Record<string, unknown>).join('；')
    }
    throw new ApiRequestError(response.status, message, apiError)
  }

  // ---- Text responses --------------------------------------------------
  if (textResponse) {
    const result = await response.text()
    assertCurrentAccount()
    return result as unknown as T
  }

  // ---- JSON / void responses ------------------------------------------
  const contentType = response.headers.get('content-type') || ''
  if (contentType.includes('application/json')) {
    const result = await response.json() as T
    assertCurrentAccount()
    return result
  }

  // No JSON content-type — try to parse, fall back to text, then void
  const text = await response.text()
  assertCurrentAccount()
  if (!text) return undefined as unknown as T
  try {
    return JSON.parse(text) as T
  } catch {
    return text as unknown as T
  }
}

// ---------------------------------------------------------------------------
// Convenience methods
// ---------------------------------------------------------------------------

export function apiGet<T>(
  path: string,
  options?: Omit<ApiFetchOptions, 'method' | 'body'>
): Promise<T> {
  return apiFetch<T>(path, { ...options, method: 'GET' })
}

export function apiPost<T>(
  path: string,
  body?: unknown,
  options?: Omit<ApiFetchOptions, 'method' | 'body'>
): Promise<T> {
  return apiFetch<T>(path, {
    ...options,
    method: 'POST',
    body: body ? JSON.stringify(body) : undefined
  })
}

export function apiPut<T>(
  path: string,
  body?: unknown,
  options?: Omit<ApiFetchOptions, 'method' | 'body'>
): Promise<T> {
  return apiFetch<T>(path, {
    ...options,
    method: 'PUT',
    body: body ? JSON.stringify(body) : undefined
  })
}

export function apiDelete<T = void>(
  path: string,
  options?: Omit<ApiFetchOptions, 'method' | 'body'>
): Promise<T> {
  return apiFetch<T>(path, { ...options, method: 'DELETE' })
}
