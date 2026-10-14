import { create } from 'zustand'
import { checkAuth, login, loginByEmailCode, logout } from '@/services/auth'
import type { UserInfo, LoginRequest } from '@shared/types'
import { getRefreshToken, clearTokens } from '@/services/tokenStore'

export interface AuthState {
  user: UserInfo | null
  isAuthenticated: boolean
  isLoading: boolean
  error: string | null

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

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  isAuthenticated: false,
  isLoading: false,
  error: null,

  checkSession: async (): Promise<boolean> => {
    set({ isLoading: true, error: null })
    try {
      const user = await checkAuth()
      if (user) {
        set({ user, isAuthenticated: true, isLoading: false })
        return true
      }
      set({ user: null, isAuthenticated: false, isLoading: false })
      return false
    } catch {
      set({ user: null, isAuthenticated: false, isLoading: false })
      return false
    }
  },

  login: async (account: string, password: string): Promise<boolean> => {
    set({ isLoading: true, error: null })
    try {
      const req: LoginRequest = { account, password }
      const user = await login(req)
      set({ user, isAuthenticated: true, isLoading: false })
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
      set({ user, isAuthenticated: true, isLoading: false })
      return true
    } catch (error) {
      const message = extractErrorMessage(error)
      set({ isLoading: false, error: message })
      return false
    }
  },

  logout: async (): Promise<void> => {
    try {
      const refreshToken = (await getRefreshToken()) || undefined
      await logout(refreshToken)
    } catch {
      // The refresh token may already be invalid; ignore API errors.
    } finally {
      await clearTokens()
      set({ user: null, isAuthenticated: false, isLoading: false, error: null })
    }
  },

  clearError: () => set({ error: null }),
}))

if (typeof window !== 'undefined') {
  window.addEventListener('auth:logout', () => {
    void useAuthStore.getState().logout()
  })
}
