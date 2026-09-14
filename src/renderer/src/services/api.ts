import { API_BASE_URL, STORAGE_KEYS } from '@/utils/constants'
import type { UserInfo, RefreshRequest, ApiError } from '@shared/types'

// ---------------------------------------------------------------------------
// Token refresh state — a shared promise so that concurrent 401s only
// trigger ONE refresh request at a time.
// ---------------------------------------------------------------------------

let refreshPromise: Promise<string | null> | null = null

/**
 * Attempt to refresh the JWT cookie by calling POST /api/auth/refresh.
 * Returns the new refresh token on success, or `null` on failure.
 * Concurrent callers share the same in-flight promise.
 */
async function doRefresh(): Promise<string | null> {
  if (refreshPromise) return refreshPromise

  const token = localStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN)
  if (!token) return null

  refreshPromise = (async (): Promise<string | null> => {
    try {
      const response = await fetch(`${API_BASE_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ refreshToken: token } satisfies RefreshRequest)
      })
      if (!response.ok) return null

      const data: UserInfo = await response.json()
      if (data.refreshToken) {
        localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, data.refreshToken)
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
 * Clean up auth state and notify the app to redirect to login.
 */
function dispatchAuthLogout(): void {
  localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN)
  window.dispatchEvent(new CustomEvent('auth:logout'))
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
 * - Always sets `credentials: 'include'` so the HttpOnly JWT cookie is sent.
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

  const headers = new Headers(customHeaders)
  if (!headers.has('Content-Type') && rest.body) {
    headers.set('Content-Type', 'application/json')
  }

  const executeFetch = (): Promise<Response> => {
    const signal = timeoutMs
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(rest.signal ? [rest.signal] : [])])
      : rest.signal
    return fetch(path, { ...rest, signal, headers, credentials: 'include' })
  }

  let response = await executeFetch()

  // ---- 401 / 403 handling: refresh once, then retry ---------------------
  // The backend inconsistently returns 401 for auth endpoints and 403 for
  // other endpoints when the session is missing or expired.  We treat both
  // status codes as potential auth failures and attempt a token refresh.
  if ((response.status === 401 || response.status === 403) && !skipRefresh) {
    const newToken = await doRefresh()
    if (newToken !== null) {
      // Retry the original request with the refreshed cookie
      response = await executeFetch()
      if (response.status === 401 || response.status === 403) {
        // Still unauthorized after refresh — no more retries (prevent loops)
        dispatchAuthLogout()
        throw new ApiRequestError(
          response.status,
          'Authentication failed after token refresh'
        )
      }
    } else {
      dispatchAuthLogout()
      throw new ApiRequestError(401, 'Session expired, please log in again')
    }
  }

  // ---- Non-OK responses ------------------------------------------------
  if (!response.ok) {
    let message = `Request failed: ${response.statusText}`
    let apiError: ApiError | undefined
    try {
      const errorBody = (await response.json()) as ApiError
      if (errorBody?.message) message = errorBody.message
      apiError = errorBody
    } catch {
      // Response body is not JSON — keep the default message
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
