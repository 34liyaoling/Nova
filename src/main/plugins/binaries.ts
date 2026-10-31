/**
 * 按平台二进制（P5）：`binaries[]` 选源、逐源 sha256 校验、多源回退、全局缓存。
 *
 * <p>设计要点（对齐 Trae 的「按平台按需下载」）：</p>
 * <ul>
 *   <li>字节落 `~/.nova/cache/bin/<sha256>/`（跨账号共享，内容寻址）；</li>
 *   <li>插件包内 `bin/` 只写<b>指针</b>（JSON：缓存路径 + 指纹 + 平台），不复制大文件；</li>
 *   <li>缓存按 LRU 清理（只保留最近使用的若干份），也可传 {@code keep} 指定保留。</li>
 * </ul>
 */
import { createHash } from 'crypto'
import { existsSync } from 'fs'
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'fs/promises'
import { basename, dirname, join } from 'path'
import type { PackageBinary } from './packageSpec'

/** 单个二进制上限：覆盖 ffmpeg / 原生模块，又挡住畸形巨包。 */
export const MAX_BINARY_BYTES = 512 * 1024 * 1024
const INDEX_FILE = '.index.json'

export type FetchLike = typeof fetch

export interface BinaryDeps {
  fetchImpl?: FetchLike
  now?: () => number
}

export interface BinaryResult {
  ok: boolean
  path?: string
  error?: string
}

interface BinIndexEntry {
  lastUsedAt: number
  size: number
}

interface BinIndex {
  version: 1
  entries: Record<string, BinIndexEntry>
}

/** 当前平台可用的二进制（同一 dest 只取一条，已由清单校验保证唯一）。 */
export function selectBinaries(
  binaries: PackageBinary[] | undefined,
  platform: string,
  arch: string
): PackageBinary[] {
  return (binaries ?? []).filter((bin) => bin.platform === platform && bin.arch === arch)
}

function indexFile(cacheDir: string): string {
  return join(cacheDir, INDEX_FILE)
}

async function readIndex(cacheDir: string): Promise<BinIndex> {
  try {
    const parsed = JSON.parse(await readFile(indexFile(cacheDir), 'utf-8')) as BinIndex
    if (!parsed?.entries || typeof parsed.entries !== 'object') return { version: 1, entries: {} }
    return parsed
  } catch {
    return { version: 1, entries: {} }
  }
}

async function writeIndex(cacheDir: string, index: BinIndex): Promise<void> {
  await mkdir(cacheDir, { recursive: true })
  const file = indexFile(cacheDir)
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify(index, null, 2), 'utf-8')
  if (existsSync(file)) await rm(file, { force: true })
  await rename(tmp, file)
}

async function touch(cacheDir: string, sha: string, size: number, now: () => number): Promise<void> {
  const index = await readIndex(cacheDir)
  index.entries[sha] = { lastUsedAt: now(), size }
  await writeIndex(cacheDir, index)
}

async function downloadOne(
  url: string,
  temp: string,
  expectedSha: string,
  expectedSize: number | undefined,
  deps: BinaryDeps
): Promise<void> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const res = await fetchImpl(url, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`)

  const reader = res.body.getReader()
  const hash = createHash('sha256')
  let total = 0
  const handle = await open(temp, 'w')
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_BINARY_BYTES) throw new Error('二进制超过大小上限')
      hash.update(value)
      await handle.write(value)
    }
  } finally {
    await handle.close()
  }

  if (expectedSize && expectedSize > 0 && total !== expectedSize) {
    throw new Error(`二进制大小不符：期望 ${expectedSize}，实际 ${total}`)
  }
  const actual = hash.digest('hex')
  if (actual !== expectedSha.toLowerCase()) throw new Error('sha256 校验失败，已丢弃下载文件')
}

/**
 * 确保某平台二进制已在全局缓存中（存在即复用；不存在则按 url → mirrors 逐源回退）。
 */
export async function ensureBinary(
  bin: PackageBinary,
  cacheDir: string,
  deps: BinaryDeps = {}
): Promise<BinaryResult> {
  const sha = bin.sha256.toLowerCase()
  const dir = join(cacheDir, sha)
  const file = join(dir, basename(bin.dest))
  const now = deps.now ?? Date.now

  if (existsSync(file)) {
    await touch(cacheDir, sha, bin.size ?? 0, now).catch(() => undefined)
    return { ok: true, path: file }
  }

  const sources = [bin.url, ...(bin.mirrors ?? [])]
  const temp = join(dir, `.${basename(bin.dest)}.part`)
  await mkdir(dir, { recursive: true })

  let lastError = '没有可用下载源'
  for (const source of sources) {
    try {
      await downloadOne(source, temp, sha, bin.size, deps)
      await rename(temp, file)
      await touch(cacheDir, sha, bin.size ?? 0, now).catch(() => undefined)
      return { ok: true, path: file }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
      await rm(temp, { force: true }).catch(() => undefined)
    }
  }
  return { ok: false, error: lastError }
}

/** 包内 `bin/` 指针路径（不存字节，只记录缓存位置与指纹）。 */
export function binaryPointerPath(packageDir: string, dest: string): string {
  return join(packageDir, dest)
}

export async function writeBinaryPointer(
  packageDir: string,
  bin: PackageBinary,
  cachePath: string
): Promise<void> {
  const file = binaryPointerPath(packageDir, bin.dest)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(
    file,
    JSON.stringify(
      {
        sha256: bin.sha256.toLowerCase(),
        platform: bin.platform,
        arch: bin.arch,
        path: cachePath
      },
      null,
      2
    ),
    'utf-8'
  )
}

export interface PruneOptions {
  /** 保留最近使用的份数（默认 16）。 */
  maxEntries?: number
  /** 无论 LRU 位置都保留的 sha256（仍被某个已安装插件引用）。 */
  keep?: string[]
}

/** 按 LRU 清理全局二进制缓存；返回被删除的 sha256。 */
export async function pruneBinaryCache(
  cacheDir: string,
  options: PruneOptions = {}
): Promise<string[]> {
  const maxEntries = options.maxEntries ?? 16
  const keep = new Set((options.keep ?? []).map((s) => s.toLowerCase()))
  const index = await readIndex(cacheDir)

  const sorted = Object.entries(index.entries).sort(
    (a, b) => b[1].lastUsedAt - a[1].lastUsedAt
  )
  const removed: string[] = []
  sorted.forEach(([sha], position) => {
    if (position < maxEntries || keep.has(sha)) return
    removed.push(sha)
    delete index.entries[sha]
  })
  if (removed.length === 0) return removed

  for (const sha of removed) {
    await rm(join(cacheDir, sha), { recursive: true, force: true }).catch(() => undefined)
  }
  await writeIndex(cacheDir, index)
  return removed
}

/** 列出缓存中已有的 sha256（排障 / 引用校验用）。 */
export async function listCachedBinaries(cacheDir: string): Promise<string[]> {
  try {
    return (await readdir(cacheDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
  } catch {
    return []
  }
}
