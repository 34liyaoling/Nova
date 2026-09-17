import { STORAGE_KEYS } from '@/utils/constants'

/**
 * Token 存取统一入口。
 *
 * Electron 环境下优先走主进程 safeStorage 加密存储（window.nova.tokenStore）；
 * 无桥（纯浏览器/调试）时优雅回退到 localStorage。
 *
 * 带内存缓存：首次读取后记住，避免每次请求都触发一次 IPC/存储读。
 */

let cachedAccess: string | null | undefined
let cachedRefresh: string | null | undefined

function hasSafeStorage(): boolean {
  return (
    typeof window !== 'undefined' &&
    !!window.nova?.isElectron &&
    !!window.nova?.tokenStore
  )
}

async function loadTokens(): Promise<{ access: string | null; refresh: string | null }> {
  if (hasSafeStorage()) {
    const [access, refresh] = await Promise.all([
      window.nova.tokenStore.getAccess(),
      window.nova.tokenStore.getRefresh()
    ])
    return { access: access ?? null, refresh: refresh ?? null }
  }
  return {
    access: localStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN),
    refresh: localStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN)
  }
}

export async function getAccessToken(): Promise<string | null> {
  if (cachedAccess === undefined) {
    cachedAccess = (await loadTokens()).access
  }
  return cachedAccess
}

export async function getRefreshToken(): Promise<string | null> {
  if (cachedRefresh === undefined) {
    cachedRefresh = (await loadTokens()).refresh
  }
  return cachedRefresh
}

export async function setAccessToken(token: string | null): Promise<void> {
  cachedAccess = token
  if (hasSafeStorage()) {
    await window.nova.tokenStore.setAccess(token)
  } else if (token) {
    localStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, token)
  } else {
    localStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN)
  }
}

export async function setRefreshToken(token: string | null): Promise<void> {
  cachedRefresh = token
  if (hasSafeStorage()) {
    await window.nova.tokenStore.setRefresh(token)
  } else if (token) {
    localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, token)
  } else {
    localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN)
  }
}

export async function clearTokens(): Promise<void> {
  cachedAccess = null
  cachedRefresh = null
  if (hasSafeStorage()) {
    await window.nova.tokenStore.clear()
  } else {
    localStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN)
    localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN)
  }
}