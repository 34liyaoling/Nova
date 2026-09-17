import { API_BASE_URL } from '@/utils/constants'
import type {
  UserInfo,
  LoginRequest,
  RegisterRequest,
  SendCodeRequest,
  RefreshRequest
} from '@shared/types'
import { apiPost, apiGet } from './api'
import { setAccessToken, setRefreshToken, clearTokens } from './tokenStore'

/**
 * 认证 / 授权成功后，把 accessToken 与 refreshToken 交给 tokenStore 安全存储。
 */
async function persistTokens(user: UserInfo): Promise<void> {
  if (user.accessToken) await setAccessToken(user.accessToken)
  if (user.refreshToken) await setRefreshToken(user.refreshToken)
}

/**
 * POST /api/auth/register
 * On success, saves accessToken + refreshToken to the secure token store.
 */
export async function register(body: RegisterRequest): Promise<UserInfo> {
  const user = await apiPost<UserInfo>(
    `${API_BASE_URL}/auth/register`,
    body,
    { skipRefresh: true }
  )
  await persistTokens(user)
  return user
}

/**
 * POST /api/auth/login
 * On success, saves accessToken + refreshToken to the secure token store.
 */
export async function login(body: LoginRequest): Promise<UserInfo> {
  const user = await apiPost<UserInfo>(
    `${API_BASE_URL}/auth/login`,
    body,
    { skipRefresh: true }
  )
  await persistTokens(user)
  return user
}

/**
 * POST /api/auth/refresh
 * On success, saves the new accessToken + refreshToken to the secure token store.
 */
export async function refresh(body: RefreshRequest): Promise<UserInfo> {
  const user = await apiPost<UserInfo>(
    `${API_BASE_URL}/auth/refresh`,
    body,
    { skipRefresh: true }
  )
  await persistTokens(user)
  return user
}

/**
 * GET /api/auth/check
 * Returns user info if the Bearer token is valid.
 * Allows 401 auto-refresh (no skipRefresh) so an expired token can be
 * transparently renewed on app startup.
 */
export async function checkAuth(): Promise<UserInfo> {
  return apiGet<UserInfo>(`${API_BASE_URL}/auth/check`)
}

/**
 * POST /api/auth/logout
 * Clears the stored tokens on success.
 */
export async function logout(refreshToken?: string): Promise<void> {
  await apiPost<void>(
    `${API_BASE_URL}/auth/logout`,
    { refreshToken },
    { skipRefresh: true }
  )
  await clearTokens()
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
