import { API_BASE_URL } from '@/utils/constants'
import type { UserInfo, RefreshRequest, ApiError } from '@shared/types'
import { getAccessToken, getRefreshToken, setAccessToken, setRefreshToken, clearTokens } from './tokenStore'

// ---------------------------------------------------------------------------
// Token refresh state — a shared promise so that concurrent 401s only
// trigger ONE refresh request at a time.
// ---------------------------------------------------------------------------

let refreshPromise: Promise<string | null> | null = null

/**
 * Attempt to refresh the JWT by calling POST /api/auth/refresh and swap in the
 * new access token (Bearer header on the next retry). Returns the new refresh
 * token on success, or `null` on failure. Concurrent callers share the same
 * in-flight promise.
 */
export async function doRefresh(): Promise<string | null> {
  if (refreshPromise) return refreshPromise

  const token = await getRefreshToken()
  if (!token) return null

  refreshPromise = (async (): Promise<string | null> => {
    try {
      const response = await fetch(`${API_BASE_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: token } satisfies RefreshRequest)
      })
      if (!response.ok) return null

      const data: UserInfo = await response.json()
      if (data.refreshToken) {
        await setRefreshToken(data.refreshToken)
        if (data.accessToken) await setAccessToken(data.accessToken)
        return data.refreshToken
      }
      return null
    } catch {
      return null
    } finally {
      refreshPromise = null
    }
  })()

  return refreshPromise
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
  const { skipRefresh, textResponse, timeoutMs, headers: customHeaders, ...rest } = options

  const baseHeaders = new Headers(customHeaders)
  if (!baseHeaders.has('Content-Type') && rest.body) {
    baseHeaders.set('Content-Type', 'application/json')
  }

  const executeFetch = async (): Promise<Response> => {
    // 每次请求都重取 access token 并附加 Authorization: Bearer，保证 refresh 后重试能带上新 token
    const headers = new Headers(baseHeaders)
    const accessToken = await getAccessToken()
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
    const signal = timeoutMs
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(rest.signal ? [rest.signal] : [])])
      : rest.signal
    return fetch(path, { ...rest, signal, headers })
  }

  let response = await executeFetch()

  // ---- 401 / 403 handling: refresh once, then retry ---------------------
  // The backend inconsistently returns 401 for auth endpoints and 403 for
  // other endpoints when the session is missing or expired.  We treat both
  // status codes as potential auth failures and attempt a token refresh.
  if ((response.status === 401 || response.status === 403) && !skipRefresh) {
    // 刷新之前先看一眼有没有 refreshToken：有 → 刷新失败即「会话过期」；
    // 没有 → 只是未登录。两者都清 token，但只有前者额外广播过期事件。
    const hadRefreshToken = (await getRefreshToken()) !== null
    const newToken = await doRefresh()
    if (newToken !== null) {
      // Retry the original request with the refreshed cookie
      response = await executeFetch()
      if (response.status === 401 || response.status === 403) {
        // Still unauthorized after refresh — no more retries (prevent loops)
        dispatchAuthLogout(true)
        throw new ApiRequestError(
          response.status,
          'Authentication failed after token refresh'
        )
      }
    } else {
      dispatchAuthLogout(hadRefreshToken)
      throw new ApiRequestError(401, 'Session expired, please log in again')
    }
  }

  // ---- Non-OK responses ------------------------------------------------
  if (!response.ok) {
    let message = `Request failed: ${response.statusText || response.status}`
    let apiError: ApiError | undefined
    const rawBody = await response.text().catch(() => '')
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
    return (await response.text()) as unknown as T
  }

  // ---- JSON / void responses ------------------------------------------
  const contentType = response.headers.get('content-type') || ''
  if (contentType.includes('application/json')) {
    return response.json() as Promise<T>
  }

  // No JSON content-type — try to parse, fall back to text, then void
  const text = await response.text()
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
