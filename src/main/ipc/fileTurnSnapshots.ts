import { app, ipcMain } from 'electron'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

/**
 * 按「轮」归档的文件快照（只在用户本机）。
 *
 * <p>为什么需要它：对话回退只删后端状态，磁盘上的文件仍是错的；要支持「回退到第 N 轮之前」，
 * 必须留下该轮动过哪些文件、动手前是什么样。</p>
 *
 * <p><b>数据边界（硬约束）</b>：内容、路径、哈希全部只落 `userData`，
 * 不上传服务器、不随账号同步；后端只拿到一个 `userMessageId` 作为轮次键。</p>
 *
 * <p><b>快照键</b>：该轮用户消息 id（后端 `started` 事件回传）。检查点本身就带
 * `messageId`，回退时无需额外映射。</p>
 *
 * <p><b>只记 agent 内置文件工具</b>：写文件 / 编辑文件 / 删除文件。命令行、MCP、
 * 用户在编辑器里的改动不记录（与业界口径一致，也避免范围失控）。</p>
 *
 * <p>存储布局：</p>
 * <pre>
 *   &lt;userData&gt;/file-snapshots/&lt;conversationId&gt;/
 *     turns/&lt;messageId&gt;.json     每轮清单（entries）
 *     objects/&lt;sha256&gt;.gz        内容寻址的内容块
 *     _backup/&lt;messageId&gt;-&lt;ts&gt;/ 还原前备份
 * </pre>
 */

const MANIFEST_VERSION = 1
/** 单文件快照上限：超过只记哈希与元数据，回退时该文件标记不可用。 */
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
/** 单轮快照总上限。 */
const MAX_TURN_BYTES = 64 * 1024 * 1024
/** 保留轮数 / 天数。 */
const MAX_TURNS = 50
const MAX_AGE_DAYS = 30

export interface TurnFileEntry {
  /** 绝对路径（本机；不上传）。 */
  path: string
  root: string
  existedBefore: boolean
  beforeHash: string | null
  beforeSize: number
  afterExists: boolean
  afterHash: string | null
  afterSize: number
  /** 内容超过上限或读写失败：只能记元数据，回退时跳过该文件。 */
  contentSkipped: boolean
}

interface TurnManifest {
  version: number
  conversationId: number
  messageId: number
  createdAt: string
  bytes: number
  entries: TurnFileEntry[]
}

export interface TurnFileSummaryItem {
  /** 相对项目根的路径（根外文件给绝对路径）。 */
  path: string
  root: string
  kind: 'created' | 'modified' | 'deleted'
  /** 该文件内容是否可回退（超限/读取失败为 false）。 */
  available: boolean
}

/**
 * 一轮的快照摘要。
 *
 * <p>`available=false`（没有快照）与 `items=[]`（有快照但没动文件）必须分开，
 * 前端才能说清「这轮没改文件」与「这轮没有快照」。</p>
 */
export interface TurnFileSummary {
  available: boolean
  items: TurnFileSummaryItem[]
}

export interface TurnRestoreResult {
  ok: boolean
  /** 该轮是否存在快照；false 表示老会话或无文件改动。 */
  available: boolean
  restored: number
  removed: number
  skipped: number
  conflicts: Array<{ path: string; reason: string }>
}

/** 当前正在进行的轮：conversationId → userMessageId。 */
const currentTurn = new Map<number, number>()
/** 清单内存缓存：`<cid>:<mid>` → manifest。 */
const manifestCache = new Map<string, TurnManifest>()
/** 每轮已写字节数，用于单轮上限。 */
const turnBytes = new Map<string, number>()

// ── 路径与小工具 ─────────────────────────────────────────────────────────

function snapshotRoot(conversationId: number): string {
  return join(app.getPath('userData'), 'file-snapshots', String(conversationId))
}

function manifestPath(conversationId: number, messageId: number): string {
  return join(snapshotRoot(conversationId), 'turns', `${messageId}.json`)
}

function blobPath(hash: string): string {
  return join(app.getPath('userData'), 'file-snapshots', 'objects', `${hash}.gz`)
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 规范化绝对路径：拒绝相对路径（可能被诱导师出工作区），绝对路径统一 resolve。 */
function normalizeAbsPath(p: string): string | null {
  if (!isAbsolute(p)) return null
  return resolve(p)
}

function relativeOrAbsolute(root: string, absPath: string): string {
  const rel = relative(root, absPath)
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    return rel.split(sep).join('/')
  }
  return absPath
}

function writeBlob(hash: string, content: string): void {
  const target = blobPath(hash)
  if (existsSync(target)) return
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, gzipSync(Buffer.from(content, 'utf8')))
  renameSync(tmp, target)
}

function readBlob(hash: string): string | null {
  try {
    return gunzipSync(readFileSync(blobPath(hash))).toString('utf8')
  } catch {
    return null
  }
}

function saveManifest(manifest: TurnManifest): void {
  const target = manifestPath(manifest.conversationId, manifest.messageId)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(manifest), 'utf-8')
  renameSync(tmp, target)
  manifestCache.set(`${manifest.conversationId}:${manifest.messageId}`, manifest)
}

function loadManifest(conversationId: number, messageId: number): TurnManifest | null {
  const key = `${conversationId}:${messageId}`
  const cached = manifestCache.get(key)
  if (cached) return cached
  try {
    const file = manifestPath(conversationId, messageId)
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as TurnManifest
    if (parsed.version !== MANIFEST_VERSION || !Array.isArray(parsed.entries)) return null
    manifestCache.set(key, parsed)
    return parsed
  } catch (e) {
    console.warn('[snapshot] 读取清单失败，按无快照处理:', e)
    return null
  }
}

// ── 对外：轮次切换与记录 ─────────────────────────────────────────────────

/** 标记某会话进入新一轮：之后的内置文件工具写入都归到该 userMessageId。 */
export function setCurrentTurn(conversationId: number, messageId: number): void {
  if (!Number.isInteger(conversationId) || !Number.isInteger(messageId)) return
  currentTurn.set(conversationId, messageId)
  // 进入新轮时顺带做一次保留策略清理（不引入定时器）
  try {
    sweepOldTurns(conversationId)
  } catch (e) {
    console.warn('[snapshot] 清理旧快照失败（不影响任务）:', e)
  }
}

/**
 * 记录一次内置文件工具的写入。
 *
 * <p>同一轮内同一文件只保留「首次触碰前」的内容（回退目标），以及「最后一次写入后」的
 * 哈希与内容（撤销回退时正向还原、以及冲突判定）。</p>
 */
export function recordTurnSnapshot(
  conversationId: number,
  root: string,
  absPath: string,
  oldContent: string | null,
  newContent: string,
  existsAfter: boolean
): void {
  const messageId = currentTurn.get(conversationId)
  if (!messageId) return
  const safePath = normalizeAbsPath(absPath)
  if (!safePath) return

  try {
    const manifest = loadManifest(conversationId, messageId) ?? {
      version: MANIFEST_VERSION,
      conversationId,
      messageId,
      createdAt: new Date().toISOString(),
      bytes: 0,
      entries: []
    }

    const beforeText = oldContent
    const afterText = existsAfter ? newContent : null
    const beforeSize = beforeText === null ? 0 : Buffer.byteLength(beforeText, 'utf8')
    const afterSize = afterText === null ? 0 : Buffer.byteLength(afterText, 'utf8')
    const key = `${conversationId}:${messageId}`
    const used = turnBytes.get(key) ?? manifest.bytes

    const existing = manifest.entries.find((e) => e.path === safePath)
    if (!existing) {
      const skipped =
        beforeSize > MAX_SNAPSHOT_BYTES || afterSize > MAX_SNAPSHOT_BYTES || used + beforeSize + afterSize > MAX_TURN_BYTES
      const beforeHash = beforeText === null ? null : sha256(beforeText)
      const afterHash = afterText === null ? null : sha256(afterText)
      if (!skipped) {
        if (beforeHash) writeBlob(beforeHash, beforeText as string)
        if (afterHash) writeBlob(afterHash, afterText as string)
      }
      manifest.entries.push({
        path: safePath,
        root,
        existedBefore: beforeText !== null,
        beforeHash,
        beforeSize,
        afterExists: existsAfter,
        afterHash,
        afterSize,
        contentSkipped: skipped
      })
      if (!skipped) {
        manifest.bytes = used + beforeSize + afterSize
        turnBytes.set(key, manifest.bytes)
      }
      if (skipped) {
        console.warn('[snapshot] 文件过大，只记元数据:', safePath)
      }
    } else {
      // 后续写入：更新「最终状态」，回退目标（before）保持不变
      if (afterText !== null && afterSize <= MAX_SNAPSHOT_BYTES && !existing.contentSkipped) {
        const hash = sha256(afterText)
        writeBlob(hash, afterText)
        existing.afterHash = hash
        existing.afterSize = afterSize
      }
      existing.afterExists = existsAfter
      if (!existsAfter) existing.afterHash = null
    }

    saveManifest(manifest)
  } catch (e) {
    console.warn('[snapshot] 记录快照失败（不影响工具执行）:', e)
  }
}

// ── 对外：预览与还原 ────────────────────────────────────────────────────

/**
 * 一轮的文件快照摘要。
 *
 * <p>`available=false` 与 `items=[]` 是两件事：前者是「这一轮没有快照」
 * （旧对话 / 未记录 / 已被保留策略淘汰），后者是「有记录，但这轮没动过文件」。
 * 弹窗据此说不同的话，避免把「没改文件」误读成「功能坏了」。</p>
 */
export function summarizeTurn(conversationId: number, messageId: number): TurnFileSummary {
  const manifest = loadManifest(conversationId, messageId)
  if (!manifest) return { available: false, items: [] }
  return {
    available: true,
    items: manifest.entries.map((e) => ({
      path: relativeOrAbsolute(e.root, e.path),
      root: e.root,
      kind: !e.existedBefore ? 'created' : !e.afterExists ? 'deleted' : 'modified',
      available: !e.contentSkipped && (e.beforeHash !== null || !e.existedBefore)
    }))
  }
}

/**
 * 还原该轮的文件状态。
 *
 * @param direction back=回退（回到该轮开始前）；forward=撤销回退（回到该轮结束后）
 * @param force     true=冲突文件也覆盖；false=有冲突就整批不执行，交前端确认
 */
export function restoreTurn(
  conversationId: number,
  messageId: number,
  direction: 'back' | 'forward',
  force: boolean
): TurnRestoreResult {
  const manifest = loadManifest(conversationId, messageId)
  if (!manifest || manifest.entries.length === 0) {
    return { ok: true, available: false, restored: 0, removed: 0, skipped: 0, conflicts: [] }
  }

  const conflicts: Array<{ path: string; reason: string }> = []
  for (const entry of manifest.entries) {
    if (entry.contentSkipped) {
      conflicts.push({ path: entry.path, reason: '文件超过快照上限，未保存内容' })
      continue
    }
    const actual = readCurrent(entry.path)
    // 冲突判定：当前内容既不是「回合前」也不是「回合后」，说明被外部改过。
    // 只比对单侧会把「已经回退过、再回退一次」误判成冲突。
    const matchesBefore =
      actual.exists === entry.existedBefore && actual.hash === entry.beforeHash
    const matchesAfter = actual.exists === entry.afterExists && actual.hash === entry.afterHash
    if (!matchesBefore && !matchesAfter) {
      conflicts.push({ path: entry.path, reason: '文件在该轮之后被修改过' })
    }
  }

  if (conflicts.length > 0 && !force) {
    return { ok: false, available: true, restored: 0, removed: 0, skipped: 0, conflicts }
  }

  const backupDir = join(snapshotRoot(conversationId), '_backup', `${messageId}-${Date.now()}`)
  let restored = 0
  let removed = 0
  let skipped = 0

  for (const entry of manifest.entries) {
    if (entry.contentSkipped) {
      skipped += 1
      continue
    }
    const targetExists = direction === 'back' ? entry.existedBefore : entry.afterExists
    const targetHash = direction === 'back' ? entry.beforeHash : entry.afterHash

    // 还原前备份当前文件（尽力而为，失败不阻断）
    try {
      if (existsSync(entry.path)) {
        mkdirSync(backupDir, { recursive: true })
        const name = `${basename(entry.path)}.${sha256(entry.path).slice(0, 8)}.bak`
        writeFileSync(join(backupDir, name), readFileSync(entry.path))
      }
    } catch (e) {
      console.warn('[snapshot] 备份失败（继续还原）:', entry.path, e)
    }

    try {
      if (!targetExists) {
        if (existsSync(entry.path)) {
          rmSync(entry.path, { force: true })
          removed += 1
        }
        continue
      }
      if (!targetHash) {
        skipped += 1
        continue
      }
      const content = readBlob(targetHash)
      if (content === null) {
        skipped += 1
        continue
      }
      mkdirSync(dirname(entry.path), { recursive: true })
      writeFileSync(entry.path, content, 'utf-8')
      restored += 1
    } catch (e) {
      console.warn('[snapshot] 还原失败:', entry.path, e)
      skipped += 1
    }
  }

  console.info(
    `[snapshot] restore conversation=${conversationId} turn=${messageId} dir=${direction} ` +
      `restored=${restored} removed=${removed} skipped=${skipped} conflicts=${conflicts.length}`
  )
  return { ok: true, available: true, restored, removed, skipped, conflicts }
}

function readCurrent(path: string): { exists: boolean; hash: string | null } {
  try {
    if (!existsSync(path)) return { exists: false, hash: null }
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) {
      // 大文件不读内容，交给冲突判定（无法比对即视为冲突）
      return { exists: true, hash: `size:${stat.size}` }
    }
    return { exists: true, hash: sha256(readFileSync(path, 'utf-8')) }
  } catch {
    return { exists: false, hash: null }
  }
}

// ── 保留策略 ────────────────────────────────────────────────────────────

/**
 * 保留策略：每会话最多 50 轮、30 天；超限删除最旧的清单。
 * 内容块不做即时回收（多轮共用），由 `purgeOrphanBlobs` 在清理时统一处理。
 */
export function sweepOldTurns(conversationId: number): void {
  const dir = join(snapshotRoot(conversationId), 'turns')
  if (!existsSync(dir)) return
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const full = join(dir, f)
      return { full, mtime: statSync(full).mtimeMs }
    })
    .sort((a, b) => b.mtime - a.mtime)

  const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000
  files.forEach((file, index) => {
    if (index < MAX_TURNS && file.mtime >= cutoff) return
    try {
      rmSync(file.full, { force: true })
      const mid = Number(basename(file.full, '.json'))
      if (Number.isFinite(mid)) manifestCache.delete(`${conversationId}:${mid}`)
    } catch (e) {
      console.warn('[snapshot] 删除旧清单失败:', file.full, e)
    }
  })
  purgeOrphanBlobs()
}

/** 删除没有任何清单引用的内容块（简单引用扫描；失败仅告警）。 */
function purgeOrphanBlobs(): void {
  try {
    const objectsDir = join(app.getPath('userData'), 'file-snapshots', 'objects')
    if (!existsSync(objectsDir)) return
    const referenced = new Set<string>()
    const root = join(app.getPath('userData'), 'file-snapshots')
    for (const conv of readdirSync(root)) {
      const turnsDir = join(root, conv, 'turns')
      if (!existsSync(turnsDir)) continue
      for (const f of readdirSync(turnsDir)) {
        if (!f.endsWith('.json')) continue
        try {
          const m = JSON.parse(readFileSync(join(turnsDir, f), 'utf-8')) as TurnManifest
          for (const e of m.entries ?? []) {
            if (e.beforeHash) referenced.add(e.beforeHash)
            if (e.afterHash) referenced.add(e.afterHash)
          }
        } catch {
          // 单份清单损坏不影响其它
        }
      }
    }
    for (const blob of readdirSync(objectsDir)) {
      if (!blob.endsWith('.gz')) continue
      const hash = basename(blob, '.gz')
      if (!referenced.has(hash)) rmSync(join(objectsDir, blob), { force: true })
    }
  } catch (e) {
    console.warn('[snapshot] 清理孤立内容块失败:', e)
  }
}

/** 删除某会话的全部本机快照（会话被删除时调用，避免磁盘残留）。 */
export function dropConversationSnapshots(conversationId: number): void {
  try {
    rmSync(snapshotRoot(conversationId), { recursive: true, force: true })
    for (const key of Array.from(manifestCache.keys())) {
      if (key.startsWith(`${conversationId}:`)) manifestCache.delete(key)
    }
    currentTurn.delete(conversationId)
    purgeOrphanBlobs()
  } catch (e) {
    console.warn('[snapshot] 清理会话快照失败:', e)
  }
}

// ── IPC 注册 ────────────────────────────────────────────────────────────

/**
 * 注册本机快照相关 IPC。
 *
 * <p>渲染层只传会话 id、轮次（用户消息 id）与还原方向；路径与内容始终留在主进程，
 * 不经过网络、也不写入后端。</p>
 */
export function registerFileTurnSnapshotHandlers(): void {
  ipcMain.handle('file-turns:begin', (_event, conversationId: unknown, messageId: unknown) => {
    if (typeof conversationId !== 'number' || typeof messageId !== 'number') {
      return { ok: false }
    }
    setCurrentTurn(conversationId, messageId)
    return { ok: true }
  })

  ipcMain.handle('file-turns:summary', (_event, conversationId: unknown, messageId: unknown) => {
    if (typeof conversationId !== 'number' || typeof messageId !== 'number') {
      return { available: false, items: [] }
    }
    return summarizeTurn(conversationId, messageId)
  })

  ipcMain.handle('file-turns:drop', (_event, conversationId: unknown) => {
    if (typeof conversationId !== 'number') return { ok: false }
    dropConversationSnapshots(conversationId)
    return { ok: true }
  })

  ipcMain.handle(
    'file-turns:restore',
    (
      _event,
      conversationId: unknown,
      messageId: unknown,
      direction: unknown,
      force: unknown
    ): TurnRestoreResult => {
      if (typeof conversationId !== 'number' || typeof messageId !== 'number') {
        return { ok: false, available: false, restored: 0, removed: 0, skipped: 0, conflicts: [] }
      }
      const dir = direction === 'forward' ? 'forward' : 'back'
      return restoreTurn(conversationId, messageId, dir, force === true)
    }
  )
}

// ── 测试/诊断导出 ───────────────────────────────────────────────────────

export function resetSnapshotStateForTest(): void {
  currentTurn.clear()
  manifestCache.clear()
  turnBytes.clear()
}
