import { IPC_CHANNELS } from '../../shared/ipcChannels'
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
import { GitSnapshotStore, type GitNumstatChange } from '../git/gitSnapshotStore'
import { launchMode } from '../runtime/launchMode'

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
/** 还原前备份的保留份数（每会话）：备份是兜底，不是归档，留着最近几份即可。 */
const MAX_BACKUPS = 10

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
  /** git=整工作区影子快照；manifest=旧版逐文件清单（只覆盖内置文件工具）。 */
  source?: 'git' | 'manifest'
  items: TurnFileSummaryItem[]
}

export interface TurnRestoreResult {
  ok: boolean
  /**
   * 该轮是否存在快照。
   * <p>false = 老会话 / 已过保留期（无清单可读）；true + 全部计数为 0 = 有快照但这轮没改文件。
   * 两者不能混为一谈，否则「没改文件」会被误报成「快照缺失」。</p>
   */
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

// ── Git 影子快照（整工作区）─────────────────────────────────────────────
//
// 逐文件清单只认内置文件工具；影子仓库用 `add -A` 收录整棵工作区（尊重 .gitignore），
// 二进制按字节存。两者并存：有 git 记录走 git，没有则回落到逐文件清单。

/**
 * 开发期默认开启；打包版等真机验证后再打开（环境变量可强制开启）。
 *
 * <p>判据必须走 launchMode.isPackagedBuild，不能用 app.isPackaged —— 后者在未打包
 * 运行时也返回 true，会把 dev 判成打包版，让「开发期默认开启」静默变成恒关
 * （这条影子快照因此在 dev 里一直没被真正跑过）。</p>
 */
const GIT_SNAPSHOTS_ENABLED = !launchMode.isPackagedBuild || process.env.NOVA_GIT_SNAPSHOTS === '1'

interface GitTurnRecord {
  root: string
  /** 本轮开始前的树（= 上一轮的 postSha）；null = 首轮，没有基线。 */
  preSha: string | null
  postSha: string
  at: string
}

interface GitConversationState {
  version: 1
  /** 每个项目根最近一次提交：下一轮的 preSha 就从这里取。 */
  lastPost: Record<string, string>
  turns: Record<string, GitTurnRecord>
  /** 最近一次「回退」发生前的工作区，供撤销回退正向还原。 */
  undoAnchor: {
    root: string
    /** 回退前的快照（撤销时正向还原的目标）。 */
    sha: string
    /** 回退后工作区所处的快照（= 该轮 preSha），用于区分「回退差异」与「用户又改的」。 */
    fromSha?: string | null
    at: string
  } | null
}

const gitStateCache = new Map<number, GitConversationState>()
let gitStore: GitSnapshotStore | null = null

function getGitStore(): GitSnapshotStore {
  if (!gitStore) gitStore = new GitSnapshotStore(join(app.getPath('userData'), 'git-snapshots'))
  return gitStore
}

function gitStatePath(conversationId: number): string {
  return join(app.getPath('userData'), 'git-snapshots', 'conversations', `${conversationId}.json`)
}

function loadGitState(conversationId: number): GitConversationState {
  const cached = gitStateCache.get(conversationId)
  if (cached) return cached
  const empty: GitConversationState = { version: 1, lastPost: {}, turns: {}, undoAnchor: null }
  try {
    const file = gitStatePath(conversationId)
    if (!existsSync(file)) return empty
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as GitConversationState
    if (parsed.version !== 1) return empty
    parsed.lastPost ??= {}
    parsed.turns ??= {}
    parsed.undoAnchor ??= null
    gitStateCache.set(conversationId, parsed)
    return parsed
  } catch {
    return empty
  }
}

function saveGitState(conversationId: number, state: GitConversationState): void {
  try {
    const file = gitStatePath(conversationId)
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(state), 'utf-8')
    renameSync(tmp, file)
    gitStateCache.set(conversationId, state)
  } catch (e) {
    console.warn('[snapshot] 保存 git 快照状态失败:', e)
  }
}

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
      // 后续写入：更新「最终状态」，回退目标（before）保持不变。
      // 字节预算按实际写入的内容块累计 —— 同一文件反复写同样占盘，不能只算首版。
      if (afterText !== null && !existing.contentSkipped) {
        if (afterSize > MAX_SNAPSHOT_BYTES || used + afterSize > MAX_TURN_BYTES) {
          // 超限：不再保存这一版内容。before 内容仍在，回退（back）可用；
          // 正向还原会因缺 afterHash 而跳过 —— 可解释的降级，不静默写坏。
          existing.afterHash = null
          console.warn('[snapshot] 单轮快照超限，跳过该文件后续版本:', safePath)
        } else {
          const hash = sha256(afterText)
          writeBlob(hash, afterText)
          existing.afterHash = hash
          existing.afterSize = afterSize
          manifest.bytes = used + afterSize
          turnBytes.set(key, manifest.bytes)
        }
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
  if (!manifest) {
    return { ok: true, available: false, restored: 0, removed: 0, skipped: 0, conflicts: [] }
  }
  if (manifest.entries.length === 0) {
    // 有清单但这轮没动文件：可用，只是没什么可还原（不能算「无快照」）
    return { ok: true, available: true, restored: 0, removed: 0, skipped: 0, conflicts: [] }
  }

  const conflicts: Array<{ path: string; reason: string }> = []
  /** 冲突/无内容文件：force=false 时逐个跳过，其余文件照常还原。 */
  const blocked = new Set<string>()
  for (const entry of manifest.entries) {
    if (entry.contentSkipped) {
      conflicts.push({ path: entry.path, reason: '文件超过快照上限，未保存内容' })
      blocked.add(entry.path)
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
      blocked.add(entry.path)
    }
  }

  // 冲突只跳过「这一个文件」，不整轮放弃：调用方文案是「跳过这些文件」，
  // 一个冲突连带拖住同轮其它文件，会让多轮回退越退越少、且与提示不符。
  // force=true 时全部覆盖。

  const backupDir = join(snapshotRoot(conversationId), '_backup', `${messageId}-${Date.now()}`)
  let restored = 0
  let removed = 0
  let skipped = 0

  for (const entry of manifest.entries) {
    if (entry.contentSkipped || (!force && blocked.has(entry.path))) {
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
  // ok=false 表示「有文件没还原」，调用方据此弹确认；force 覆盖后视为完成
  return { ok: conflicts.length === 0 || force, available: true, restored, removed, skipped, conflicts }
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

// ── Git 快照：提交 / 预览 / 还原 ─────────────────────────────────────────

/**
 * gc 触发点：回合提交成功后异步跑一次（节流在 store 内部，按仓库 7 天一次，落盘记忆）。
 *
 * <p>早前把节流状态放进程内存，等于每次启动都要 gc 一遍 —— 大仓库会拖慢启动后的第一轮。</p>
 */
function maybeGc(root: string): void {
  try {
    void getGitStore()
      .maybeGc(root)
      .catch(() => undefined)
  } catch {
    // gc 失败不影响主流程
  }
}

/**
 * 回合前基线：发送前把「当前工作区」提交为 pre 树。
 *
 * <p>为什么不是只在第一轮做：回合之间用户可能在编辑器里改文件、新建文件。这些改动
 * 若不算进 pre 树，就会被卷进本轮的 post 提交，回退本轮时被一并删掉 —— 属于静默数据丢失。
 * 所以每轮发送前都检查一次：有变化就提交成 pre-turn（含未跟踪文件），没变化直接复用 lastPost。</p>
 *
 * <p>在 SSE 请求发出前 await，agent 尚未开始写文件，不存在竞态。空项目也会留空提交。</p>
 */
export async function ensureBaseline(
  conversationId: number,
  root: string
): Promise<{ ok: boolean; sha?: string }> {
  if (!GIT_SNAPSHOTS_ENABLED) return { ok: false }
  // 主进程解析不出根时才用调用方传入的值（见 effectiveRoot 的说明）
  const rootKey = effectiveRoot(conversationId, root)
  if (!rootKey) return { ok: false }
  try {
    const store = getGitStore()
    if (!(await store.available())) return { ok: false }
    // 统一成绝对路径再做键：`D:/x` 与 `D:\x` 指向同一个影子仓库，
    // 键不归一就会出现「同一项目两份基线、pre 取不到」的怪状。
    const state = loadGitState(conversationId)
    const hasBaseline = Boolean(state.lastPost[rootKey])
    if (hasBaseline && !(await store.hasChanges(rootKey))) {
      return { ok: true, sha: state.lastPost[rootKey] }
    }
    const result = await store.commit(rootKey, hasBaseline ? 'nova pre-turn' : 'nova baseline', {
      allowEmpty: true
    })
    if (!result.sha) return { ok: false }
    state.lastPost[rootKey] = result.sha
    saveGitState(conversationId, state)
    return { ok: true, sha: result.sha }
  } catch (e) {
    console.warn('[snapshot] git 基线提交失败，回退将使用逐文件清单:', e)
    return { ok: false }
  }
}

/** 回合结束时的通知载荷：本轮 pre→post 的全部文件变化（git 口径，已含行数）。 */
export interface TurnCommitEvent {
  conversationId: number
  messageId: number
  root: string
  changes: GitNumstatChange[]
}

/**
 * 回合快照提交完成的回调。
 *
 * <p>变更追踪（fileHandlers）只认内置写文件工具，命令行/MCP 改的文件它看不见；
 * 而 git 快照看得到全部。这里把两者接起来：提交完成后回调一次，让追踪侧按
 * git 结果补齐本轮记录 —— 否则「智能体明明改了文件却不出卡」会一直存在。</p>
 */
let turnCommitListener: ((event: TurnCommitEvent) => void) | null = null

export function setTurnCommitListener(fn: ((event: TurnCommitEvent) => void) | null): void {
  turnCommitListener = fn
}

/**
 * 会话根目录解析回调（由 fileHandlers 注册）。
 *
 * <p>渲染层不一定知道本轮真正的执行根：未手选项目时，会话根只存在于主进程的
 * `sessionRoots`。根为空 → 快照被静默跳过 → 没有 pre 基线 → 轮末补账也不发生，
 * 于是命令行（run_command / MCP）改的文件永远进不了卡片。</p>
 *
 * <p>命令实际执行在哪个目录，主进程是最清楚的，所以这里**以主进程的根为准**，
 * 渲染层传来的值只在主进程解析不出时兜底。</p>
 */
let turnRootResolver: ((conversationId: number) => string | null) | null = null

export function setTurnRootResolver(
  fn: ((conversationId: number) => string | null) | null
): void {
  turnRootResolver = fn
}

/** 本轮真实工作区根（已归一化为绝对路径）；都解析不出时返回空串表示「不做快照」。 */
function effectiveRoot(conversationId: number, root: string): string {
  const resolved = turnRootResolver?.(conversationId)
  const chosen = resolved && resolved.trim() ? resolved : root
  return chosen ? resolve(chosen) : ''
}

/** 回合结束：把整棵工作区提交成快照。失败只降级，不影响对话。 */
export async function commitTurn(
  conversationId: number,
  messageId: number,
  root: string
): Promise<{ ok: boolean; sha?: string }> {
  if (!GIT_SNAPSHOTS_ENABLED) return { ok: false }
  // 与 ensureBaseline 用同一套根解析与归一化键，否则 pre 取不到
  const rootKey = effectiveRoot(conversationId, root)
  if (!rootKey) return { ok: false }
  try {
    const store = getGitStore()
    if (!(await store.available())) return { ok: false }
    const state = loadGitState(conversationId)
    const key = String(messageId)
    const existing = state.turns[key]
    const preSha = state.lastPost[rootKey] ?? null
    const result = await store.commit(rootKey, `nova turn ${messageId}`)
    if (!result.sha) return { ok: false }

    // 重复提交同一轮（收尾钩子被触发两次、或调用方传了过期的 messageId）：
    // 工作区自上次提交后又回到同一棵树时，直接返回，不覆盖已有记录的时间戳与 preSha。
    if (existing && !result.changed && existing.postSha === result.sha) {
      return { ok: true, sha: result.sha }
    }

    const before = existing ? existing.preSha : preSha
    state.lastPost[rootKey] = result.sha
    state.turns[key] = {
      root: rootKey,
      // 一轮的「之前」一旦确定就不可改写（首轮就是确定的 null，也不能被后来补上）。
      // 用 existing ? ... : ... 而不是 `??`：null 在这里是有意义的取值，不是「未设置」。
      preSha: before,
      postSha: result.sha,
      at: new Date().toISOString()
    }
    saveGitState(conversationId, state)
    maybeGc(rootKey)

    // 只在「首次登记这一轮」时补账：重复提交（过期 messageId / 工作区又被改过）
    // 如果把新差异算到旧轮头上，卡片内容与真实回合就错位了。
    if (turnCommitListener) {
      let changes: GitNumstatChange[] = []
      if (!existing && before) {
        try {
          changes = await store.numstatChanges(rootKey, before, result.sha)
        } catch (e) {
          console.warn('[snapshot] 读取本轮 git 变更失败（卡片可能缺少命令行改动）:', e)
        }
      }
      // 没有 git 变更也要回调：追踪侧还要按磁盘对账 —— 本轮「建了又删」的文件
      // 在 pre/post 里都不存在（git 天然看不见），但 write_file 已把它记成「新增」。
      turnCommitListener({ conversationId, messageId, root: rootKey, changes })
    }
    return { ok: true, sha: result.sha }
  } catch (e) {
    console.warn('[snapshot] git 快照提交失败，回退将使用逐文件清单:', e)
    return { ok: false }
  }
}

/** 本轮 pre → post 的文件变化；没有记录或没有基线（首轮）时返回 null（回落清单）。 */
async function gitSummary(
  conversationId: number,
  messageId: number
): Promise<TurnFileSummaryItem[] | null> {
  if (!GIT_SNAPSHOTS_ENABLED) return null
  const record = loadGitState(conversationId).turns[String(messageId)]
  if (!record || !record.preSha) return null
  const store = getGitStore()
  if (!(await store.available())) return null
  const changes = await store.diffFiles(record.root, record.preSha, record.postSha)
  return changes.map((c) => ({
    path: relativeOrAbsolute(record.root, join(record.root, c.path)),
    root: record.root,
    kind: c.kind,
    available: true
  }))
}

/** 预览（IPC 用）：优先 git，其次逐文件清单。 */
export async function summarizeTurnAsync(
  conversationId: number,
  messageId: number
): Promise<TurnFileSummary> {
  const items = await gitSummary(conversationId, messageId)
  if (items) return { available: true, source: 'git', items }
  return { ...summarizeTurn(conversationId, messageId), source: 'manifest' }
}

function describeGitConflict(path: string, status: string): { path: string; reason: string } {
  return {
    path,
    reason: status.startsWith('D') ? '文件在该轮之后被删除' : '文件在该轮之后被修改过'
  }
}

/**
 * 还原（IPC 用）：有 git 记录走 git 还原，否则回落逐文件清单。
 *
 * <p>git 路径下，逐文件还原会覆盖「目标轮及其之后全部轮次」的改动 —— 不再需要逐轮
 * 反序累加；冲突只跳过出问题的那个文件，不再「一条脏文件拖累整轮」。还原只改工作区、
 * 不动 HEAD，`lastPost` 随之指向还原后的树，下一轮的基线才落在正确的时间线上。</p>
 */
export async function restoreTurnAsync(
  conversationId: number,
  messageId: number,
  direction: 'back' | 'forward',
  force: boolean
): Promise<TurnRestoreResult> {
  if (GIT_SNAPSHOTS_ENABLED) {
    const state = loadGitState(conversationId)
    const record = state.turns[String(messageId)]
    if (record) {
      const store = getGitStore()
      if (await store.available()) {
        if (direction === 'back' && record.preSha) {
          // 撤销回退要回到「回退发生前」的工作区：先记下当前快照，再逐文件回退。
          // 逐文件还原只改工作区、不动 HEAD；lastPost 记的是「工作区对应的树」，
          // 所以回退后必须指向 preSha —— 下一次基线提交/下一轮 pre 才落在回退点上。
          const head = await store.head(record.root)
          // 还原前工作区应有的样子：优先 lastPost（连续回退时 HEAD 还停在更晚的树上，
          // 拿 HEAD 当期望值会把「上一轮回退造成的差异」误判成用户手改，整批跳过文件）
          const previous = state.lastPost[record.root] ?? head
          const expected = previous && previous !== record.preSha ? previous : undefined
          const res = await store.restore(record.root, record.preSha, force, expected)
          // lastPost 必须跟着工作区走：即使这次一个文件都不需要动（工作区已经是目标状态），
          // 也要指向 preSha —— 否则下一次回退会拿更晚的树当期望值，把「已经正确的文件」
          // 全判成用户手改，回退变成一堆冲突弹窗。
          const moved = state.lastPost[record.root] !== record.preSha
          if (moved) state.lastPost[record.root] = record.preSha
          if (res.restored > 0 || res.removed > 0) {
            if (previous && previous !== record.preSha) {
              state.undoAnchor = {
                root: record.root,
                sha: previous,
                fromSha: record.preSha,
                at: new Date().toISOString()
              }
            }
          }
          if (moved) saveGitState(conversationId, state)
          return {
            ok: res.ok,
            available: res.available,
            restored: res.restored,
            removed: res.removed,
            skipped: 0,
            conflicts: res.conflicts.map((c) => describeGitConflict(c.path, c.status))
          }
        }
        if (direction === 'forward' && state.undoAnchor) {
          const anchor = state.undoAnchor
          // 期望状态 = 回退后工作区所处的快照：用户在那之后又改过的文件才算冲突
          const res = await store.restore(
            anchor.root,
            anchor.sha,
            force,
            anchor.fromSha ?? undefined
          )
          if (res.restored > 0 || res.removed > 0 || res.ok) {
            state.lastPost[anchor.root] = anchor.sha
            // 还有冲突没还原就保留锚点，让用户可以再点一次「仍然覆盖」
            if (res.ok) state.undoAnchor = null
            saveGitState(conversationId, state)
          }
          return {
            ok: res.ok,
            available: res.available,
            restored: res.restored,
            removed: res.removed,
            skipped: 0,
            conflicts: res.conflicts.map((c) => describeGitConflict(c.path, c.status))
          }
        }
      }
    }
  }
  return restoreTurn(conversationId, messageId, direction, force)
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
  pruneBackups(conversationId)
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

/**
 * 还原前备份（`_backup/<messageId>-<ts>/`）的保留策略：每会话最多 10 份、30 天。
 *
 * <p>每次还原都会把当前文件复制一份进来，反复回退 / 撤销会无限增长；
 * 备份只是「万一还原错了」的兜底，保留最近几份就够。</p>
 */
function pruneBackups(conversationId: number): void {
  const dir = join(snapshotRoot(conversationId), '_backup')
  if (!existsSync(dir)) return
  try {
    const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000
    readdirSync(dir)
      .map((name) => ({ full: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .forEach((entry, index) => {
        if (index < MAX_BACKUPS && entry.mtime >= cutoff) return
        rmSync(entry.full, { recursive: true, force: true })
      })
  } catch (e) {
    console.warn('[snapshot] 清理旧备份失败:', e)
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
  // 启动时清理孤儿影子仓库（来源项目已不存在且超过宽限期），不阻塞窗口
  void getGitStore()
    .sweepRepos()
    .catch(() => undefined)

  ipcMain.handle(IPC_CHANNELS.FILE_TURNS_BEGIN, (_event, conversationId: unknown, messageId: unknown) => {
    if (typeof conversationId !== 'number' || typeof messageId !== 'number') {
      return { ok: false }
    }
    setCurrentTurn(conversationId, messageId)
    return { ok: true }
  })

  ipcMain.handle(
    IPC_CHANNELS.FILE_TURNS_BASELINE,
    async (_event, conversationId: unknown, root: unknown) => {
      if (typeof conversationId !== 'number' || typeof root !== 'string') return { ok: false }
      return ensureBaseline(conversationId, root)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.FILE_TURNS_SUMMARY,
    async (_event, conversationId: unknown, messageId: unknown) => {
      if (typeof conversationId !== 'number' || typeof messageId !== 'number') {
        return { available: false, source: 'manifest' as const, items: [] }
      }
      return summarizeTurnAsync(conversationId, messageId)
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.FILE_TURNS_COMMIT,
    async (_event, conversationId: unknown, messageId: unknown, root: unknown) => {
      if (
        typeof conversationId !== 'number' ||
        typeof messageId !== 'number' ||
        typeof root !== 'string'
      ) {
        return { ok: false }
      }
      return commitTurn(conversationId, messageId, root)
    }
  )

  ipcMain.handle(IPC_CHANNELS.FILE_TURNS_DROP, (_event, conversationId: unknown) => {
    if (typeof conversationId !== 'number') return { ok: false }
    dropConversationSnapshots(conversationId)
    // 该会话的 git 映射一并清掉；影子仓库本体按项目复用，不在这里删
    try {
      rmSync(gitStatePath(conversationId), { force: true })
      gitStateCache.delete(conversationId)
    } catch (e) {
      console.warn('[snapshot] 清理会话 git 快照状态失败:', e)
    }
    return { ok: true }
  })

  ipcMain.handle(
    IPC_CHANNELS.FILE_TURNS_RESTORE,
    async (
      _event,
      conversationId: unknown,
      messageId: unknown,
      direction: unknown,
      force: unknown
    ) => {
      if (typeof conversationId !== 'number' || typeof messageId !== 'number') {
        return { ok: false, available: false, restored: 0, removed: 0, skipped: 0, conflicts: [] }
      }
      const dir = direction === 'forward' ? 'forward' : 'back'
      return restoreTurnAsync(conversationId, messageId, dir, force === true)
    }
  )
}

// ── 测试/诊断导出 ───────────────────────────────────────────────────────

export function resetSnapshotStateForTest(): void {
  currentTurn.clear()
  manifestCache.clear()
  turnBytes.clear()
}
