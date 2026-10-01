import { app, ipcMain, safeStorage } from 'electron'
import { readFile, writeFile } from 'fs/promises'
import { join } from 'path'

/**
 * Token 存储：accessToken / refreshToken 用 Electron safeStorage 加密后持久化到
 * userData 下的 auth-tokens.json（Windows 走 DPAPI），渲染进程通过 IPC 读写，
 * 避免 token 落在 localStorage（明文、易被 XSS 窃取）。
 *
 * safeStorage 不可用时回退为 base64 明文（仍是本地持久化，尽力而为）。
 */

interface TokenFile {
  access: string | null
  refresh: string | null
}

function tokenFilePath(): string {
  return join(app.getPath('userData'), 'auth-tokens.json')
}

async function readTokens(): Promise<TokenFile> {
  try {
    const raw = await readFile(tokenFilePath(), 'utf-8')
    const parsed = JSON.parse(raw) as Partial<TokenFile>
    return { access: parsed.access ?? null, refresh: parsed.refresh ?? null }
  } catch {
    return { access: null, refresh: null }
  }
}

async function writeTokens(tokens: TokenFile): Promise<void> {
  await writeFile(tokenFilePath(), JSON.stringify(tokens), 'utf-8')
}

function encrypt(value: string | null): string | null {
  if (!value) return null
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.encryptString(value).toString('base64')
    }
    return Buffer.from(value, 'utf-8').toString('base64')
  } catch (err) {
    console.error('[tokenStore] encrypt failed:', err)
    return null
  }
}

function decrypt(value: string | null): string | null {
  if (!value) return null
  try {
    const buf = Buffer.from(value, 'base64')
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(buf)
    }
    return buf.toString('utf-8')
  } catch (err) {
    console.error('[tokenStore] decrypt failed:', err)
    return null
  }
}

/**
 * 一次性写入 access + refresh（加密后落盘）。
 * 供网页登录（webLogin.ts）在主进程里直接落地兑换来的令牌使用 ——
 * 那条链路不经过渲染层，不能走 IPC handler。
 */
export async function saveTokens(access: string | null, refresh: string | null): Promise<void> {
  await writeTokens({ access: encrypt(access), refresh: encrypt(refresh) })
}

/**
 * 注册 token 存取 IPC handler。必须在 app ready 之后调用（依赖 userData / safeStorage）。
 */
export function registerTokenStoreHandlers(): void {
  ipcMain.handle('token:get-access', async () => decrypt((await readTokens()).access))
  ipcMain.handle('token:set-access', async (_e, token: string | null) => {
    const tokens = await readTokens()
    tokens.access = encrypt(token)
    await writeTokens(tokens)
  })
  ipcMain.handle('token:get-refresh', async () => decrypt((await readTokens()).refresh))
  ipcMain.handle('token:set-refresh', async (_e, token: string | null) => {
    const tokens = await readTokens()
    tokens.refresh = encrypt(token)
    await writeTokens(tokens)
  })
  ipcMain.handle('token:clear', async () => {
    await writeTokens({ access: null, refresh: null })
  })
}