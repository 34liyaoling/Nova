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
let authGeneration = 0
let writes: Promise<void> = Promise.resolve()

export function getAuthGeneration(): number { return authGeneration }

/** 退出开始时立即使在途续期失效，仍保留凭证供服务端吊销请求使用。 */
export function invalidateAuthSession(): number { return ++authGeneration }

function enqueueWrite(action: () => Promise<void>): Promise<void> {
  const next = writes.then(action)
  writes = next.catch(() => {})
  return next
}

async function persistPair(access: string | null, refresh: string | null): Promise<void> {
  if (hasSafeStorage()) {
    await window.nova.tokenStore.replace(access, refresh)
  } else {
    if (access) localStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, access)
    else localStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN)
    localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN)
  }
}

export async function setTokens(access: string, refresh: string): Promise<void> {
  ++authGeneration
  cachedAccess = access
  cachedRefresh = refresh
  await enqueueWrite(() => persistPair(access, refresh))
}

export async function updateTokensIfCurrent(generation: number, previousRefresh: string,
                                          access: string, refresh: string): Promise<boolean> {
  if (generation !== authGeneration || cachedRefresh !== previousRefresh) return false
  cachedAccess = access
  cachedRefresh = refresh
  await enqueueWrite(() => persistPair(access, refresh))
  return generation === authGeneration
}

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
    const generation = authGeneration
    const tokens = await loadTokens()
    if (generation === authGeneration && cachedAccess === undefined) cachedAccess = tokens.access
  }
  return cachedAccess ?? null
}

export async function getRefreshToken(): Promise<string | null> {
  if (cachedRefresh === undefined) {
    const generation = authGeneration
    const tokens = await loadTokens()
    if (generation === authGeneration && cachedRefresh === undefined) cachedRefresh = tokens.refresh
  }
  return cachedRefresh ?? null
}

export async function clearTokens(): Promise<void> {
  ++authGeneration
  cachedAccess = null
  cachedRefresh = null
  await enqueueWrite(() => persistPair(null, null))
}
