import { create } from 'zustand'
import { checkAuth, login, register, logout } from '@/services/auth'
import type { UserInfo, LoginRequest, RegisterRequest } from '@shared/types'
import { STORAGE_KEYS } from '@/utils/constants'

export interface AuthState {
  user: UserInfo | null
  isAuthenticated: boolean
  isLoading: boolean
  error: string | null

  checkSession: () => Promise<boolean>
  login: (account: string, password: string) => Promise<boolean>
  register: (req: RegisterRequest) => Promise<boolean>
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
      if (user.refreshToken) {
        localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, user.refreshToken)
      }
      set({ user, isAuthenticated: true, isLoading: false })
      return true
    } catch (error) {
      const message = extractErrorMessage(error)
      set({ isLoading: false, error: message })
      return false
    }
  },

  register: async (req: RegisterRequest): Promise<boolean> => {
    set({ isLoading: true, error: null })
    try {
      const user = await register(req)
      if (user.refreshToken) {
        localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, user.refreshToken)
      }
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
      const refreshToken = localStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN) || undefined
      await logout(refreshToken)
    } catch {
      // The refresh token may already be invalid; ignore API errors.
    } finally {
      localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN)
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
