import { STORAGE_KEYS } from '@/utils/constants'

/**
 * Token 存取统一入口。
 *
 * Electron 环境下优先走主进程 safeStorage 加密存储（window.nova.tokenStore）；
 * 无桥（纯浏览器/调试）时回退到 localStorage，但仅允许存放短期 access token：
 * refresh token 是长期凭据，浏览器路径不做持久化（只留内存，会话期内可用，
 * 刷新页面即失效），避免明文长期凭据被本地脚本直接读取。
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
  // 迁移清理：旧版本曾把 refresh token 明文写入 localStorage，浏览器路径读到时
  // 主动删除，只返回 null（当次会话若需要 refresh 凭据，以内存缓存为准）。
  localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN)
  return {
    access: localStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN),
    refresh: null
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
  } else {
    // 浏览器回退：refresh token 只留在内存（cachedRefresh），不落 localStorage；
    // 同时保证旧版本残留键被清掉。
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