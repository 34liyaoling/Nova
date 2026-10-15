import { create } from 'zustand'
import { checkAuth, login, loginByEmailCode, logout } from '@/services/auth'
import type { UserInfo, LoginRequest } from '@shared/types'
import { getRefreshToken, clearTokens } from '@/services/tokenStore'
import { ApiRequestError, describeLoadError } from '@/services/api'

export interface AuthState {
  user: UserInfo | null
  isAuthenticated: boolean
  isLoading: boolean
  error: string | null
  /**
   * 启动会话校验时的「网络/服务不可达」错误（区别于明确的 401 未登录）。
   * 断网冷启动时据此显示网络错误与重试，而不是把用户直接当成未登录。
   */
  sessionCheckError: string | null

  checkSession: () => Promise<boolean>
  login: (account: string, password: string) => Promise<boolean>
  loginByEmailCode: (email: string, verifyCode: string) => Promise<boolean>
  logout: () => Promise<void>
  clearError: () => void
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  const any = error as Record<string, unknown> | null
  if (any && typeof any.message === 'string') return any.message
  if (any && typeof any.error === 'object' && any.error !== null) {
    const inner = any.error as Record<string, unknown>
    if (typeof inner.message === 'string') return inner.message
  }
  return 'An unknown error occurred'
}

/** 登出 in-flight 去重：并发 auth:logout 广播复用同一次登出流程。 */
let logoutInFlight: Promise<void> | null = null

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  isAuthenticated: false,
  isLoading: false,
  error: null,
  sessionCheckError: null,

  checkSession: async (): Promise<boolean> => {
    set({ isLoading: true, error: null, sessionCheckError: null })
    try {
      const user = await checkAuth()
      if (user) {
        set({ user, isAuthenticated: true, isLoading: false, sessionCheckError: null })
        return true
      }
      set({ user: null, isAuthenticated: false, isLoading: false, sessionCheckError: null })
      return false
    } catch (err) {
      // 401/403：服务端明确回答「令牌无效/没有令牌」= 确实未登录，不报错。
      // 其余（断网 / 超时 / 服务 5xx 拿不到响应）：保留未登录视图但挂网络错误，
      // 由登录页显示「网络不可用 + 重试」，而不是静默吞掉把用户当未登录。
      const isAuthRejection =
        err instanceof ApiRequestError && (err.status === 401 || err.status === 403)
      set({
        user: null,
        isAuthenticated: false,
        isLoading: false,
        sessionCheckError: isAuthRejection
          ? null
          : describeLoadError(err, '网络不可用，请检查网络后重试'),
      })
      return false
    }
  },

  login: async (account: string, password: string): Promise<boolean> => {
    set({ isLoading: true, error: null })
    try {
      const req: LoginRequest = { account, password }
      const user = await login(req)
      set({ user, isAuthenticated: true, isLoading: false, sessionCheckError: null })
      return true
    } catch (error) {
      const message = extractErrorMessage(error)
      set({ isLoading: false, error: message })
      return false
    }
  },

  loginByEmailCode: async (email: string, verifyCode: string): Promise<boolean> => {
    set({ isLoading: true, error: null })
    try {
      const user = await loginByEmailCode({ email, verifyCode })
      set({ user, isAuthenticated: true, isLoading: false, sessionCheckError: null })
      return true
    } catch (error) {
      const message = extractErrorMessage(error)
      set({ isLoading: false, error: message })
      return false
    }
  },

  logout: async (): Promise<void> => {
    // 幂等：多个在途请求同时 401 时，api.ts 会重复广播 auth:logout。
    // 两层去重——
    //  1) 已处于未登录态：直接返回；
    //  2) 登出流程已在进行（多个广播在同一 tick 到达、状态尚未翻转）：
    //     复用同一个 in-flight Promise。
    // 保证任意并发下只打一次 /logout、只清一次令牌；
    // App.tsx 的未登录副作用（resetAllRuns 等）也只跑一次语义。
    const current = useAuthStore.getState()
    if (!current.isAuthenticated && !current.user) return
    if (logoutInFlight) return logoutInFlight

    logoutInFlight = (async () => {
      try {
        const refreshToken = (await getRefreshToken()) || undefined
        await logout(refreshToken)
      } catch {
        // The refresh token may already be invalid; ignore API errors.
      } finally {
        await clearTokens()
        set({
          user: null,
          isAuthenticated: false,
          isLoading: false,
          error: null,
          sessionCheckError: null,
        })
      }
    })()
    try {
      await logoutInFlight
    } finally {
      logoutInFlight = null
    }
  },

  clearError: () => set({ error: null }),
}))

if (typeof window !== 'undefined') {
  window.addEventListener('auth:logout', () => {
    void useAuthStore.getState().logout()
  })
}
