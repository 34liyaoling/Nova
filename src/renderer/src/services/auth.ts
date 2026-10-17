import { API_BASE_URL } from '@/utils/constants'
import type { UserInfo, LoginRequest, EmailCodeLoginRequest } from '@shared/types'
import { apiPost, apiGet } from './api'
import { setTokens, getAuthGeneration, invalidateAuthSession } from './tokenStore'

/**
 * 认证 / 授权成功后，把 accessToken 与 refreshToken 交给 tokenStore 安全存储。
 */
async function persistTokens(user: UserInfo, generation: number): Promise<void> {
  if (generation !== getAuthGeneration()) throw new Error('登录操作已取消')
  if (!user.accessToken || !user.refreshToken) throw new Error('登录响应缺少凭证，请重新登录')
  await setTokens(user.accessToken, user.refreshToken)
  if (generation + 1 !== getAuthGeneration()) throw new Error('登录操作已取消')
}

/**
 * POST /api/auth/login
 * On success, saves accessToken + refreshToken to the secure token store.
 */
export async function login(body: LoginRequest): Promise<UserInfo> {
  const generation = invalidateAuthSession()
  const user = await apiPost<UserInfo>(
    `${API_BASE_URL}/auth/login`,
    body,
    { skipRefresh: true }
  )
  await persistTokens(user, generation)
  return user
}

/**
 * POST /api/auth/send-code — 发送邮箱登录验证码（purpose=login，与注册/重置密码键空间隔离）。
 */
export async function sendLoginCode(email: string): Promise<string> {
  return apiPost<string>(
    `${API_BASE_URL}/auth/send-code`,
    { target: email, type: 'email', purpose: 'login' },
    { skipRefresh: true }
  )
}

/**
 * POST /api/auth/login/email-code — 邮箱验证码登录。
 * On success, saves accessToken + refreshToken to the secure token store.
 */
export async function loginByEmailCode(body: EmailCodeLoginRequest): Promise<UserInfo> {
  const generation = invalidateAuthSession()
  const user = await apiPost<UserInfo>(
    `${API_BASE_URL}/auth/login/email-code`,
    body,
    { skipRefresh: true }
  )
  await persistTokens(user, generation)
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
 * Requests server revocation; authStore owns local cleanup even on failure.
 */
export async function logout(refreshToken?: string): Promise<void> {
  await apiPost<void>(
    `${API_BASE_URL}/auth/logout`,
    { refreshToken },
    { skipRefresh: true }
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
