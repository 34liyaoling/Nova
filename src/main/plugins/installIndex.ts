/**
 * 本机安装索引（`config/<uid>/<device>/installed-plugins.json`）。
 *
 * <p><b>非权威</b>：安装关系的权威是服务端 `plugin_install` 表（C4）。这份索引只为
 * 「离线可列出 / 快速判断要不要重新下载 / 迁移与排查」提供本机视图；与 DB 不一致时
 * 一律以 DB 为准修复本地（{@link pruneToDb}）。</p>
 *
 * <p>纯文件操作，不依赖 Electron，便于单测。路径由调用方经 novaPaths 给出。</p>
 */
import { existsSync } from 'fs'
import { mkdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { dirname } from 'path'

export type InstalledKind = 'skill' | 'agent' | 'mcp'

export interface InstalledPluginEntry {
  pluginId: string
  name: string
  kind: InstalledKind
  version: string
  /** ISO 时间戳。 */
  installedAt: string
  /** 安装来源；本期只有市场。 */
  source: 'market'
  /** 本机落点（目录或配置文件），便于排查。 */
  path?: string
}

export interface InstalledIndex {
  version: 1
  plugins: Record<string, InstalledPluginEntry>
}

export interface DbInstallRow {
  pluginId: string
  version?: string
}

export interface PruneResult {
  index: InstalledIndex
  removed: string[]
  updated: string[]
}

const KIND_SET = new Set<InstalledKind>(['skill', 'agent', 'mcp'])

export function emptyIndex(): InstalledIndex {
  return { version: 1, plugins: {} }
}

function normalizeEntry(raw: unknown): InstalledPluginEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const e = raw as Partial<InstalledPluginEntry>
  if (typeof e.pluginId !== 'string' || !e.pluginId) return null
  if (typeof e.name !== 'string' || !e.name) return null
  if (typeof e.kind !== 'string' || !KIND_SET.has(e.kind as InstalledKind)) return null
  return {
    pluginId: e.pluginId,
    name: e.name,
    kind: e.kind as InstalledKind,
    version: typeof e.version === 'string' ? e.version : '0.0.0',
    installedAt: typeof e.installedAt === 'string' ? e.installedAt : '',
    source: 'market',
    ...(typeof e.path === 'string' ? { path: e.path } : {})
  }
}

/** 读取索引；文件缺失或损坏一律返回空索引（索引可重建，不阻断启动）。 */
export async function readInstalledIndex(file: string): Promise<InstalledIndex> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf-8')) as {
      version?: unknown
      plugins?: unknown
    }
    const plugins: Record<string, InstalledPluginEntry> = {}
    if (parsed?.plugins && typeof parsed.plugins === 'object') {
      for (const [key, raw] of Object.entries(parsed.plugins)) {
        const entry = normalizeEntry({ ...(raw as object), pluginId: key })
        if (entry) plugins[key] = entry
      }
    }
    return { version: 1, plugins }
  } catch {
    return emptyIndex()
  }
}

/** 原子写索引（tmp → 删旧 → rename，Windows 上 rename 不能覆盖已存在文件）。 */
export async function writeInstalledIndex(file: string, index: InstalledIndex): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify(index, null, 2), 'utf-8')
  if (existsSync(file)) await rm(file, { force: true })
  await rename(tmp, file)
}

export function upsertInstalled(index: InstalledIndex, entry: InstalledPluginEntry): InstalledIndex {
  return { version: 1, plugins: { ...index.plugins, [entry.pluginId]: entry } }
}

export function removeInstalled(index: InstalledIndex, pluginId: string): InstalledIndex {
  if (!(pluginId in index.plugins)) return index
  const plugins = { ...index.plugins }
  delete plugins[pluginId]
  return { version: 1, plugins }
}

/**
 * 以 DB 为准修复本地索引：DB 里不存在的条目一律删掉；版本号以 DB 为准。
 *
 * <p>本机多出来的条目说明「服务端已经卸载」或「安装关系在别的设备完成」，
 * 本机文件留着也不会被扫描（加载器按 DB 是否安装来展示），但索引必须干净。</p>
 */
export function pruneToDb(index: InstalledIndex, rows: DbInstallRow[]): PruneResult {
  const dbIds = new Set(rows.map((r) => r.pluginId).filter((id) => typeof id === 'string'))
  const dbVersion = new Map<string, string>()
  for (const row of rows) {
    if (typeof row.version === 'string' && row.version) dbVersion.set(row.pluginId, row.version)
  }

  const plugins: Record<string, InstalledPluginEntry> = {}
  const removed: string[] = []
  const updated: string[] = []
  for (const [id, entry] of Object.entries(index.plugins)) {
    if (!dbIds.has(id)) {
      removed.push(id)
      continue
    }
    const version = dbVersion.get(id)
    if (version && version !== entry.version) {
      updated.push(id)
      plugins[id] = { ...entry, version }
    } else {
      plugins[id] = entry
    }
  }
  return { index: { version: 1, plugins }, removed, updated }
}

/**
 * 找出「本机索引里有、但 DB 已不认为安装」的条目。
 *
 * <p>用于跨设备一致性：A 设备移除某个第三方市场/插件时，B 设备下次打开市场
 * 会拿到自己账号的 DB 列表；本地多出来的条目在这里被选中，再由调用方走卸载清理。</p>
 */
export function selectEntriesNotInDb(
  index: InstalledIndex,
  activePluginIds: string[]
): InstalledPluginEntry[] {
  const active = new Set(activePluginIds)
  return Object.values(index.plugins).filter((entry) => !active.has(entry.pluginId))
}

/** 记录一次安装（覆盖同 pluginId 的旧条目）。 */
export async function recordInstalled(file: string, entry: InstalledPluginEntry): Promise<void> {
  const index = await readInstalledIndex(file)
  await writeInstalledIndex(file, upsertInstalled(index, entry))
}

/** 移除一条安装记录；文件不存在时静默成功。 */
export async function forgetInstalled(file: string, pluginId: string): Promise<void> {
  const index = await readInstalledIndex(file)
  const next = removeInstalled(index, pluginId)
  if (next === index) return
  await writeInstalledIndex(file, next)
}

/** 用 DB 列表修复本地索引，返回被删/被更新的 pluginId（便于日志）。 */
export async function syncInstalledWithDb(file: string, rows: DbInstallRow[]): Promise<PruneResult> {
  const index = await readInstalledIndex(file)
  const result = pruneToDb(index, rows)
  if (result.removed.length > 0 || result.updated.length > 0) {
    await writeInstalledIndex(file, result.index)
  }
  return result
}
