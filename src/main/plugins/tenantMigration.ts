/**
 * 旧布局 → `~/.nova` 的按账号迁移（P2a）。
 *
 * <p>时机：登录后、当前账号。顺序固定为「先复制 → 校验成功才写迁移标记」，
 * 任何一步失败都不标记，旧目录继续作为事实来源（运行时同时读新旧两套路径）。</p>
 *
 * <p>旧目录在迁移后保留 <b>7 天</b> 作为回滚窗口（{@link purgeMigratedLegacy} 到点清理）。</p>
 */
import { constants, existsSync } from 'fs'
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import {
  legacyMarketCacheRoot,
  legacyPluginConfigFile,
  legacyPluginRoot,
  marketCacheRoot,
  pluginConfigFile,
  pluginRoot,
  userStateFile
} from '../paths/novaPaths'
import type { TenantContext } from '../paths/novaPathRules'

/** 旧目录保留窗口：7 天。 */
export const LEGACY_KEEP_MS = 7 * 24 * 60 * 60 * 1000

export interface TenantState {
  /** 旧布局迁移完成标记（P2a）。 */
  migratedV1?: boolean
  migratedAt?: string
  /** 旧插件目录可清理的时间点（epoch ms）。 */
  legacyRootKeptUntil?: number
  purgedAt?: string
  [key: string]: unknown
}

export interface MigrationOutcome {
  status: 'done' | 'already' | 'failed'
  error?: string
}

export interface MigrationInputs {
  legacyRoot: string
  targetRoot: string
  legacyCacheDir: string
  targetCacheDir: string
  stateFile: string
  /** 账号配置（plugin-config.json）：迁移后把指向旧目录的启动参数改到新目录。 */
  configFile?: string
  /** 迁移前的账号配置位置（目标缺失时先复制过来再改路径）。 */
  legacyConfigFile?: string
}

async function readState(file: string): Promise<TenantState> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf-8')) as TenantState
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function writeState(file: string, state: TenantState): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8')
  if (existsSync(file)) await rm(file, { force: true })
  await rename(tmp, file)
}

/**
 * 复制目录树，**绝不覆盖**已存在的目标文件。
 *
 * <p>新布局可能已经有 P1 装下的更新版本；旧目录只是补充，覆盖会回退用户已装的新版本。
 * 符号链接一律跳过，避免把旧目录外的文件带进来。</p>
 */
async function copyTreeNoOverwrite(src: string, dest: string): Promise<void> {
  const st = await lstat(src).catch(() => null)
  if (!st) return // 源不存在：没有可迁移的内容
  if (st.isSymbolicLink()) return
  if (st.isDirectory()) {
    await mkdir(dest, { recursive: true })
    for (const entry of await readdir(src)) {
      await copyTreeNoOverwrite(join(src, entry), join(dest, entry))
    }
    return
  }
  if (!st.isFile()) return
  if (existsSync(dest)) return
  await mkdir(dirname(dest), { recursive: true })
  await copyFile(src, dest, constants.COPYFILE_EXCL)
}

/** 旧下载缓存 → 新缓存目录（同哈希已存在则跳过）。 */
async function copyCache(legacyDir: string, targetDir: string): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(legacyDir)
  } catch {
    return
  }
  await mkdir(targetDir, { recursive: true })
  for (const name of entries) {
    if (!name.endsWith('.zip')) continue
    const src = join(legacyDir, name)
    const dest = join(targetDir, name)
    if (existsSync(dest)) continue
    await copyFile(src, dest, constants.COPYFILE_EXCL)
  }
}

interface ConfigShape {
  servers?: Record<string, { command?: string; args?: string[] }>
}

/**
 * 把账号配置里指向旧插件目录的启动参数改到新目录。
 *
 * <p>归档通道安装的 MCP server 配置里是<b>绝对路径</b>；只迁移文件不改配置，
 * 7 天后旧目录一清，server 就指向不存在的脚本。这里在迁移成功时同步改写。</p>
 */
async function rewriteConfigPaths(
  configFile: string,
  legacyConfigFile: string | undefined,
  from: string,
  to: string
): Promise<void> {
  if (!existsSync(configFile) && legacyConfigFile && existsSync(legacyConfigFile)) {
    try {
      await mkdir(dirname(configFile), { recursive: true })
      await copyFile(legacyConfigFile, configFile, constants.COPYFILE_EXCL)
    } catch {
      // 复制失败说明配置文件状态本就异常，后续读取会按空配置降级。
      return
    }
  }
  if (!existsSync(configFile)) return

  const parsed = JSON.parse(await readFile(configFile, 'utf-8')) as ConfigShape
  if (!parsed?.servers || typeof parsed.servers !== 'object') return

  const rewrite = (value: string): string => value.split(from).join(to)
  let changed = false
  for (const cfg of Object.values(parsed.servers)) {
    if (!cfg || typeof cfg !== 'object') continue
    if (typeof cfg.command === 'string') {
      const next = rewrite(cfg.command)
      if (next !== cfg.command) {
        cfg.command = next
        changed = true
      }
    }
    if (Array.isArray(cfg.args)) {
      const next = cfg.args.map((arg) => (typeof arg === 'string' ? rewrite(arg) : arg))
      if (next.some((arg, i) => arg !== cfg.args?.[i])) {
        cfg.args = next
        changed = true
      }
    }
  }
  if (!changed) return

  const tmp = `${configFile}.tmp`
  await writeFile(tmp, JSON.stringify(parsed, null, 2), 'utf-8')
  if (existsSync(configFile)) await rm(configFile, { force: true })
  await rename(tmp, configFile)
}

/** 执行迁移（纯路径入参，便于单测）。 */
export async function migrateTenantFiles(inputs: MigrationInputs): Promise<MigrationOutcome> {
  const state = await readState(inputs.stateFile)
  if (state.migratedV1) return { status: 'already' }

  try {
    await copyTreeNoOverwrite(inputs.legacyRoot, inputs.targetRoot)
    await copyCache(inputs.legacyCacheDir, inputs.targetCacheDir)
    if (inputs.configFile) {
      await rewriteConfigPaths(
        inputs.configFile,
        inputs.legacyConfigFile,
        inputs.legacyRoot,
        inputs.targetRoot
      )
    }
    const now = Date.now()
    await writeState(inputs.stateFile, {
      ...state,
      migratedV1: true,
      migratedAt: new Date(now).toISOString(),
      legacyRootKeptUntil: now + LEGACY_KEEP_MS
    })
    return { status: 'done' }
  } catch (e) {
    return { status: 'failed', error: e instanceof Error ? e.message : String(e) }
  }
}

/** 迁移当前登录账号（登录后调用；失败只影响迁移，不影响本次使用）。 */
export async function migrateTenant(t: TenantContext): Promise<MigrationOutcome> {
  return migrateTenantFiles({
    legacyRoot: legacyPluginRoot(t),
    targetRoot: pluginRoot(t),
    legacyCacheDir: legacyMarketCacheRoot(),
    targetCacheDir: marketCacheRoot(),
    stateFile: userStateFile(t.userId),
    configFile: pluginConfigFile(t),
    legacyConfigFile: legacyPluginConfigFile(t)
  })
}

/**
 * 到点清理旧插件目录（7 天窗口结束）。
 *
 * <p>只删该账号的旧插件目录；旧下载缓存是全机共享的，不能因为一个账号到期就删掉
 * 其他账号还需要的字节（缓存留给统一 GC 或用户手动清）。</p>
 */
export async function purgeMigratedLegacy(t: TenantContext): Promise<'purged' | 'kept' | 'skipped'> {
  const state = await readState(userStateFile(t.userId))
  if (!state.migratedV1) return 'skipped'
  const until = state.legacyRootKeptUntil
  if (typeof until === 'number' && Date.now() < until) return 'kept'
  try {
    await rm(legacyPluginRoot(t), { recursive: true, force: true })
    await writeState(userStateFile(t.userId), {
      ...state,
      purgedAt: new Date().toISOString()
    })
    return 'purged'
  } catch {
    return 'kept'
  }
}
