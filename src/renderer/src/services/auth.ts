import { API_BASE_URL, STORAGE_KEYS } from '@/utils/constants'
import type {
  UserInfo,
  LoginRequest,
  RegisterRequest,
  SendCodeRequest,
  RefreshRequest
} from '@shared/types'
import { apiPost, apiGet } from './api'

// ---------------------------------------------------------------------------
// On success, save the refresh token to localStorage.
// On logout, remove it.
// All auth endpoints use skipRefresh: true so that a 401 does not trigger
// another refresh attempt (avoids recursion on the auth endpoints).
// ---------------------------------------------------------------------------

/**
 * POST /api/auth/register
 * On success, saves the refresh token to localStorage.
 */
export async function register(body: RegisterRequest): Promise<UserInfo> {
  const user = await apiPost<UserInfo>(
    `${API_BASE_URL}/auth/register`,
    body,
    { skipRefresh: true }
  )
  if (user.refreshToken) {
    localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, user.refreshToken)
  }
  return user
}

/**
 * POST /api/auth/login
 * On success, saves the refresh token to localStorage.
 */
export async function login(body: LoginRequest): Promise<UserInfo> {
  const user = await apiPost<UserInfo>(
    `${API_BASE_URL}/auth/login`,
    body,
    { skipRefresh: true }
  )
  if (user.refreshToken) {
    localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, user.refreshToken)
  }
  return user
}

/**
 * POST /api/auth/refresh
 * On success, saves the new refresh token to localStorage.
 */
export async function refresh(body: RefreshRequest): Promise<UserInfo> {
  const user = await apiPost<UserInfo>(
    `${API_BASE_URL}/auth/refresh`,
    body,
    { skipRefresh: true }
  )
  if (user.refreshToken) {
    localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, user.refreshToken)
  }
  return user
}

/**
 * GET /api/auth/check
 * Returns user info if the JWT cookie is valid.
 * Does NOT include a refreshToken in the response.
 * Allows 401 auto-refresh (no skipRefresh) so an expired cookie can be
 * transparently renewed on app startup.
 */
export async function checkAuth(): Promise<UserInfo> {
  return apiGet<UserInfo>(`${API_BASE_URL}/auth/check`)
}

/**
 * POST /api/auth/logout
 * Removes the refresh token from localStorage on success.
 */
export async function logout(refreshToken?: string): Promise<void> {
  await apiPost<void>(
    `${API_BASE_URL}/auth/logout`,
    { refreshToken },
    { skipRefresh: true }
  )
  localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN)
}

/**
 * POST /api/auth/send-code
 * Returns a plain-text confirmation message (not JSON).
 */
export async function sendCode(body: SendCodeRequest): Promise<string> {
  return apiPost<string>(
    `${API_BASE_URL}/auth/send-code`,
    body,
    { textResponse: true, skipRefresh: true }
  )
}

/**
 * POST /api/auth/forgot-password — 向邮箱发送找回密码验证码。
 */
export async function forgotPassword(target: string): Promise<string> {
  return apiPost<string>(
    `${API_BASE_URL}/auth/forgot-password`,
    { target },
    { skipRefresh: true }
  )
}

/**
 * POST /api/auth/reset-password — 校验验证码并重置密码。
 */
export async function resetPassword(body: {
  target: string
  verifyCode: string
  newPassword: string
  userAccount?: string
}): Promise<string> {
  return apiPost<string>(
    `${API_BASE_URL}/auth/reset-password`,
    body,
    { skipRefresh: true }
  )
}
