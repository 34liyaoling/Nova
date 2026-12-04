/**
 * 文件改动追踪 —— 「这一轮改了哪些文件」的记账与读账。
 *
 * <p>从 `ipc/fileHandlers.ts` 抽出。它同时服务三处：右栏 diff、轮次卡片、
 * 回退前的文件快照，所以既需要写账（write/edit/命令后捕获）也需要读账（按轮聚合）。
 * 记账落盘在本机 `<userData>` 下，不上传 —— 与按轮快照（`ipc/fileTurnSnapshots.ts`）
 * 是两份数据：这里是"改了什么"的展示账，那边是"能还原回去"的内容副本。</p>
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { app, ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { join, relative, resolve } from 'path'
import { countDiffLines } from '../../shared/lineDiff'
import type { FileChangeSummary } from '../../shared/types'
import {
  classifyFileContent,
  fitsContentBudget,
  resolveDeletedRecord,
  type ContentUnavailableReason
} from '../ipc/fileChangeUtils'
import { recordTurnSnapshot, type TurnCommitEvent } from '../ipc/fileTurnSnapshots'
import { isInsideRoot, normalizeForCompare, resolveRootForConversation } from '../workspace/scope'

// 档位、超时、授权清单本来就是同一份用户决策，分三个文件落盘意味着可以出现
// 「档位已切、授权没清」的半更新状态，启动还要读三次。

// ── 文件改动追踪（任务结束显示"n 个文件已更改"+diff） ───────────────────────
// conversationId → (绝对路径 → {修改前, 修改后, 记录时的沙箱根})。只追踪显式写入
// （write/edit）与 git 目录下的命令（run_command 执行后 git status/diff 捕获）。
export interface FileChangeRecord {
  oldContent: string | null
  newContent: string
  /** 记录该改动时的沙箱根：切换根后相对路径仍按当时的值计算。 */
  root: string
  /** 增/删行数在写入时预计算一次：查询（任务结束）可能多次，避免每次 O(n·m) LCS。 */
  additions: number
  deletions: number
  /**
   * 是否拿到了可用于预览的全文。
   *
   * false 有两种来源：二进制/超大文件不记内容，或内容预算用尽只留统计。
   * 界面必须据此显示「无内容可预览」，而不是把空串当成「文件被清空」。
   */
  contentAvailable?: boolean
  /** 无正文的具体原因：二进制 / 超大文件 / 会话预算用尽。界面据此给准确文案。 */
  contentUnavailableReason?: ContentUnavailableReason
  /** 重命名的原路径；有值时说明本条是一次改名，而不是新建。 */
  renamedFrom?: string
  /** 改动性质；缺省按 oldContent 是否为 null 判定。 */
  kind?: 'created' | 'modified' | 'deleted'
}

/**
 * 会话文件变更追踪 —— **按「用户消息 id」存放**。
 *
 * <p><b>为什么不能用轮次序数</b>：旧实现用 `nextTurn` 自增的绝对轮号，
 * 渲染层却按「当前页里第几个用户消息」重新数 1、2、3，而消息是分页的（每页 20 条）。
 * 于是出现三类必然错位：历史会话最新页只有 1 条 user 时，绝对第 7 轮被算成第 1 轮；
 * 单轮工具调用超过 20 条消息时最新页里根本没有 user 消息（轮号 0，卡片彻底不显示）；
 * 每轮刷新分页后轮号整体漂移（卡片跳动）。同时「发送失败也会自增」让轮号永久偏移。</p>
 *
 * <p>消息 id 由后端在 `started` 事件里给出（`userMessageId`），与 git 轮次快照
 * 用的是同一个键 —— 两个子系统终于对得上，卡片的归属不再依赖任何计数。</p>
 */
export interface ConversationTracking {
  /** 当前轮的用户消息 id；由 `tracking:begin-turn` 设置，reset 只清它。 */
  currentMessageId: number | null
  /** 消息 id → 该轮记录表。 */
  turns: Map<number, Map<string, FileChangeRecord>>
  /** begin-turn 的先后顺序（剪枝时按它截断「该轮及之后」）。 */
  order: number[]
  /** 旧格式（按序数轮号落盘）的数据：只为让历史卡片不消失，不再写入。 */
  legacyTurns: Map<number, Map<string, FileChangeRecord>>
  /** begin-turn 之前到达的写入（started 事件还没到就先改了文件）。 */
  pending: Map<string, FileChangeRecord>
}

const conversationTracking = new Map<number, ConversationTracking>()

export function emptyTracking(): ConversationTracking {
  return {
    currentMessageId: null,
    turns: new Map(),
    order: [],
    legacyTurns: new Map(),
    pending: new Map(),
  }
}

/**
 * 读路径：内存优先，未命中则读盘（**不创建**）。
 *
 * reset/query 必须用它而不是「内存里没有就当空」——主进程重启后第一次 reset
 * 若走创建路径，内存里只有空轮，250ms 后的落盘会判定「无有效轮」并把磁盘上
 * 整份历史明细删掉（历史卡片永久消失）。
 */
export function trackingForRead(conversationId: number): ConversationTracking | null {
  const cached = conversationTracking.get(conversationId)
  if (cached) return cached
  const persisted = loadTrackingFile(conversationId)
  if (persisted) conversationTracking.set(conversationId, persisted)
  return persisted
}

/** 写路径：内存 → 磁盘 → 新建。写操作绝不能丢掉磁盘上已有的历史轮。 */
export function trackingForWrite(conversationId: number): ConversationTracking {
  const loaded = trackingForRead(conversationId)
  if (loaded) return loaded
  const created = emptyTracking()
  conversationTracking.set(conversationId, created)
  return created
}

/** 取（必要时创建）某轮的记录表。 */
export function recordsOf(
  tracking: ConversationTracking,
  messageId: number
): Map<string, FileChangeRecord> {
  const existing = tracking.turns.get(messageId)
  if (existing) return existing
  const created = new Map<string, FileChangeRecord>()
  tracking.turns.set(messageId, created)
  if (!tracking.order.includes(messageId)) tracking.order.push(messageId)
  return created
}

/** 当前应写入的记录表：没有绑定轮次时落到 pending。 */
export function activeRecords(tracking: ConversationTracking): Map<string, FileChangeRecord> {
  return tracking.currentMessageId === null
    ? tracking.pending
    : recordsOf(tracking, tracking.currentMessageId)
}

/** 一组记录的（old + new）字符总量。 */
export function contentChars(records: Map<string, FileChangeRecord>): number {
  let total = 0
  for (const rec of Array.from(records.values())) {
    total += (rec.oldContent?.length ?? 0) + rec.newContent.length
  }
  return total
}

// ── 变更追踪持久化 ─────────────────────────────────────────────────────────
// 内存 Map 此前是唯一存储，主进程重启即清零，历史会话的「n 个文件已更改」卡片
// 随之永久消失。现在每个会话在 userData 下落一份 JSON，内存只做热缓存：
//   <userData>/file-change-tracking/<conversationId>.json
// 不变量：查询结果 == 该会话全部轮次的记录并集，重启不变；reset 只解绑当前轮，
// 绝不清历史。落盘任何失败都只告警，绝不阻塞工具执行。

/**
 * 追踪文件结构版本。
 *
 * v1 → v2：v1 的捕获口径有缺陷（见 captureGitChanges 注释），落盘数据里可能混入
 * 用户仓库早就存在的未跟踪文件与二进制文件（实测某会话 150 条记录 / +169271 行，
 * 其中 148 条 oldContent=null）。口径变了，旧数据不可信，故读盘时按版本丢弃 v1。
 *
 * v2 → v3：键从「自增轮号」改为「用户消息 id」。v2 数据不丢弃 —— 渲染层仍按
 * 旧口径把它当作序数轮展示（legacyTurns），否则升级一次历史卡片会全部消失。
 */
const TRACKING_VERSION = 3

/** 单文件参与 diff 的内容上限：超过视为「超大文件」不记录内容（避免几 MB 内容被切行统计与落盘）。 */
export const MAX_TRACKED_FILE_CHARS = 2 * 1024 * 1024

/**
 * 单会话变更内容的累计字符预算（old + new 之和），**按整个会话**统计。
 *
 * 记录里存的是文件全文，`tracking:get-file-changes` 会把它整份经 IPC 交给渲染层。
 * 不设上限时单会话能攒到几十兆（实测 `file-change-tracking/7.json` 74MB），
 * 查一次就同时拖死主进程与渲染进程。超预算后仍记录文件与行数，只是不带正文
 * （contentAvailable=false）—— 宁可点开看不到内容，也不能让整条链路卡住。
 */
const MAX_TOTAL_CONTENT_CHARS = 8 * 1024 * 1024

/** 单会话最多保留的记录条数（所有轮合计）。超出时丢弃最早的轮。 */
const MAX_FILES_PER_CONVERSATION = 200

/** 会话内容的累计字符数（所有轮 + pending + legacy）。 */
export function convContentChars(tracking: ConversationTracking): number {
  let total = contentChars(tracking.pending)
  for (const recs of Array.from(tracking.turns.values())) total += contentChars(recs)
  for (const recs of Array.from(tracking.legacyTurns.values())) total += contentChars(recs)
  return total
}

/** 会话累计的记录条数。 */
export function convRecordCount(tracking: ConversationTracking): number {
  let total = tracking.pending.size
  for (const recs of Array.from(tracking.turns.values())) total += recs.size
  for (const recs of Array.from(tracking.legacyTurns.values())) total += recs.size
  return total
}

/** 单次工具风暴内合并写入的防抖窗口（同文件连续 edit 只落最后一版）。 */
const TRACKING_FLUSH_DELAY_MS = 250
const trackingFlushTimers = new Map<number, NodeJS.Timeout>()

export function trackingDir(): string {
  return join(app.getPath('userData'), 'file-change-tracking')
}

export function trackingPathFor(conversationId: number): string {
  return join(trackingDir(), `${conversationId}.json`)
}

/** 同步原子写：同卷 tmp + rename，避免崩溃/断电留下写一半的 JSON。 */
export function writeTrackingFile(conversationId: number): void {
  try {
    const tracking = conversationTracking.get(conversationId)
    const nonEmptyTurns = tracking
      ? tracking.order
          .map((messageId) => [messageId, tracking.turns.get(messageId)] as const)
          .filter(([, recs]) => recs !== undefined && recs.size > 0)
      : []
    const legacyTurns = tracking
      ? Array.from(tracking.legacyTurns.entries()).filter(([, recs]) => recs.size > 0)
      : []
    // 一条有效记录都没有 → 不占磁盘
    if (!tracking || (nonEmptyTurns.length === 0 && legacyTurns.length === 0)) {
      deleteTrackingFile(conversationId)
      return
    }
    mkdirSync(trackingDir(), { recursive: true })
    const target = trackingPathFor(conversationId)
    const tmp = `${target}.tmp-${process.pid}`
    const payload = {
      version: TRACKING_VERSION,
      updatedAt: new Date().toISOString(),
      turns: nonEmptyTurns
        .sort((a, b) => a[0] - b[0])
        .map(([userMessageId, recs]) => ({
          userMessageId,
          records: Array.from(recs!.entries()),
        })),
      legacy: legacyTurns
        .sort((a, b) => a[0] - b[0])
        .map(([turn, recs]) => ({ turn, records: Array.from(recs.entries()) })),
    }
    writeFileSync(tmp, JSON.stringify(payload), 'utf-8')
    renameSync(tmp, target)
  } catch (e) {
    console.warn('[tracking] 文件变更落盘失败（不影响本次执行）:', e)
  }
}

export function deleteTrackingFile(conversationId: number): void {
  try {
    rmSync(trackingPathFor(conversationId), { force: true })
  } catch (e) {
    console.warn('[tracking] 删除持久化文件失败:', e)
  }
}

/** 安排一次防抖落盘；250ms 内的连续写入合并成一次磁盘 IO。 */
export function scheduleTrackingFlush(conversationId: number): void {
  const existing = trackingFlushTimers.get(conversationId)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    trackingFlushTimers.delete(conversationId)
    writeTrackingFile(conversationId)
  }, TRACKING_FLUSH_DELAY_MS)
  trackingFlushTimers.set(conversationId, timer)
}

/** 严格校验一条落盘记录；任何字段形状不对都丢弃该条而不是整份作废。 */
export function isFileChangeRecord(value: unknown): value is FileChangeRecord {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return (
    (r.oldContent === null || typeof r.oldContent === 'string') &&
    typeof r.newContent === 'string' &&
    typeof r.root === 'string' &&
    typeof r.additions === 'number' &&
    typeof r.deletions === 'number'
  )
}

/** 落盘的一轮 → 记录表（非法项逐条丢弃）。 */
export function parseRecordEntries(raw: unknown): Map<string, FileChangeRecord> {
  const recs = new Map<string, FileChangeRecord>()
  if (!Array.isArray(raw)) return recs
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [absPath, rec] = entry as [unknown, unknown]
    if (typeof absPath === 'string' && isFileChangeRecord(rec)) recs.set(absPath, rec)
  }
  return recs
}

/**
 * 磁盘 → 内存（仅在内存未命中时按需加载）。文件缺失/损坏/版本不符返回 null。
 *
 * v3 读 `turns[{userMessageId}]`；v2 的 `turns[{turn}]` 转成 legacyTurns 保留展示，
 * 否则升级后历史卡片全部消失。
 */
export function loadTrackingFile(conversationId: number): ConversationTracking | null {
  try {
    const path = trackingPathFor(conversationId)
    if (!existsSync(path)) return null
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as {
      version?: unknown
      turns?: unknown
      legacy?: unknown
    }
    // v1 的捕获口径有缺陷（混入整仓库未跟踪文件与二进制），数据不可信，按无历史处理。
    if (parsed.version !== 2 && parsed.version !== 3) return null

    const tracking = emptyTracking()
    if (parsed.version === 3) {
      if (Array.isArray(parsed.turns)) {
        for (const rawTurn of parsed.turns) {
          if (typeof rawTurn !== 'object' || rawTurn === null) continue
          const t = rawTurn as { userMessageId?: unknown; records?: unknown }
          if (typeof t.userMessageId !== 'number' || !Number.isInteger(t.userMessageId)) continue
          const recs = parseRecordEntries(t.records)
          if (recs.size > 0) {
            tracking.turns.set(t.userMessageId, recs)
            tracking.order.push(t.userMessageId)
          }
        }
      }
      if (Array.isArray(parsed.legacy)) {
        for (const rawTurn of parsed.legacy) {
          if (typeof rawTurn !== 'object' || rawTurn === null) continue
          const t = rawTurn as { turn?: unknown; records?: unknown }
          if (typeof t.turn !== 'number' || !Number.isInteger(t.turn)) continue
          const recs = parseRecordEntries(t.records)
          if (recs.size > 0) tracking.legacyTurns.set(t.turn, recs)
        }
      }
    } else if (Array.isArray(parsed.turns)) {
      // v2：轮号是「自增序数」，无法映射回国消息 id → 原样作为 legacy 展示
      for (const rawTurn of parsed.turns) {
        if (typeof rawTurn !== 'object' || rawTurn === null) continue
        const t = rawTurn as { turn?: unknown; records?: unknown }
        if (typeof t.turn !== 'number' || !Number.isInteger(t.turn)) continue
        const recs = parseRecordEntries(t.records)
        if (recs.size > 0) tracking.legacyTurns.set(t.turn, recs)
      }
    }
    tracking.order.sort((a, b) => a - b)
    if (tracking.turns.size === 0 && tracking.legacyTurns.size === 0) return null
    return tracking
  } catch (e) {
    console.warn('[tracking] 读取持久化文件失败，按无历史处理:', e)
    return null
  }
}

/** 退出前同步刷盘：清掉未落的防抖定时器并逐个原子写。 */
export function flushAllFileChanges(): void {
  trackingFlushTimers.forEach((timer, id) => {
    clearTimeout(timer)
    writeTrackingFile(id)
  })
  trackingFlushTimers.clear()
}

/**
 * 记录一次文件变更到指定会话（失败静默，不阻塞工具执行）。
 *
 * <p>归属：写入 `currentMessageId` 那一轮；还没收到 started 事件时先进 pending，
 * begin-turn 到达后并入。这样即使工具在事件到达前就执行完，记录也不会丢。</p>
 *
 * <p>无实际改动（old === new）时不记录：否则「读一遍再原样写回」也会弹出一张
 * 「1 个文件已更改 +0 -0」的卡。</p>
 */
export function trackFileChange(
  conversationId: number | null | undefined,
  root: string,
  absPath: string,
  oldContent: string | null,
  newContent: string,
  opts?: {
    unavailableReason?: ContentUnavailableReason
    kindOverride?: 'created' | 'modified' | 'deleted'
    renamedFrom?: string
  }
): void {
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) return
  // 只记项目根内的文件：智能体经常把探针脚本写到 %TEMP%（或仓库外的临时目录），
  // 它们不是本项目的改动，出现在「文件已更改」里纯属噪音 —— 而且多半随后就被删掉。
  if (!isInsideRoot(absPath, root)) return
  try {
    // 写路径必须先读盘：主进程重启后内存为空，直接新建会把磁盘上的历史轮覆盖掉
    const tracking = trackingForWrite(conversationId)
    const recs = activeRecords(tracking)
    // 同一文件被多次写入时保留首次记录的 oldContent（diff 对轮起点），
    // 但增删行按最新内容重算，避免每次查询重复跑 LCS。
    //
    // 这里必须用「有没有记录」判断，**不能用 `??`**：oldContent === null 是一个
    // 有意义的取值（本轮之前文件不存在），`??` 会把它当成「未设置」，于是第二次写入
    // 就把「本轮新建」的出身覆盖成磁盘上的中间内容，kind 也从 created 变成 modified。
    // 后果：智能体先建测试脚本、再改、最后删掉时，对账会把它当成「删除了一个原有文件」
    // 留在卡片里 —— 而这轮它本该没有任何痕迹。
    const existing = recs.get(absPath)
    const baseline = existing ? existing.oldContent : oldContent

    // 二进制 / 超大文件：不存正文，但**仍然保留一条记录**。
    // 旧实现直接 return，文件从卡片里凭空消失，用户以为本轮没碰过它；
    // GitHub/GitLab 的做法是列出来并标注「Binary / too large」。
    const newClass = classifyFileContent(newContent, MAX_TRACKED_FILE_CHARS)
    const oldClass =
      oldContent === null ? ('text' as const) : classifyFileContent(oldContent, MAX_TRACKED_FILE_CHARS)
    const contentIssue: ContentUnavailableReason | null =
      newClass !== 'text' ? newClass : oldClass !== 'text' ? oldClass : null

    // 与轮起点完全一致 = 这轮写了个寂寞（读后原样写回），不占卡片也不占磁盘。
    // 无正文记录（newContent 为空串）不参与这个判断，否则第二次捕获会把整条删掉。
    // 纯改名时 oldContent 与新内容完全相同，但这一条**必须保留**：用户需要看到
    // “文件从 A 改成 B”。只有普通的原样写回才抹掉。
    if (
      contentIssue === null &&
      opts?.unavailableReason === undefined &&
      opts?.renamedFrom === undefined &&
      baseline === newContent
    ) {
      if (existing) {
        recs.delete(absPath)
        scheduleTrackingFlush(conversationId)
      }
      return
    }
    if (!recs.has(absPath) && convRecordCount(tracking) >= MAX_FILES_PER_CONVERSATION) {
      // 容量上限：丢弃最早的整轮（Map 保持插入顺序），而不是只删一个文件
      const oldest = tracking.order[0]
      if (oldest !== undefined && tracking.turns.delete(oldest)) {
        tracking.order.shift()
      } else if (!recs.has(absPath) && recs.size >= MAX_FILES_PER_CONVERSATION) {
        const oldestPath = recs.keys().next().value
        if (oldestPath !== undefined) recs.delete(oldestPath)
      }
    }
    // 总量预算按整个会话算（旧实现只算当前轮，多轮累积后照样能撑爆 IPC）。
    // 判断必须扣掉该路径已有记录的占用：旧实现用 `!recs.has(absPath)`，等于让
    // 已记录的文件永久绕过预算。
    // 超预算时仍记录文件与行数，只是不带正文 —— 卡片要显示「哪些文件改了」，
    // 预览区再提示无内容可看，比整条记录消失有用得多。
    const existingChars = existing
      ? (existing.oldContent?.length ?? 0) + existing.newContent.length
      : 0
    const overBudget =
      contentIssue === null &&
      opts?.unavailableReason === undefined &&
      !fitsContentBudget({
        totalChars: convContentChars(tracking),
        existingChars,
        incomingChars: (baseline?.length ?? 0) + newContent.length,
        limit: MAX_TOTAL_CONTENT_CHARS,
      })
    if (overBudget) console.warn('[trackFileChange] 会话内容预算用尽，只保留统计:', absPath)
    const unavailableReason: ContentUnavailableReason | null =
      opts?.unavailableReason ?? contentIssue ?? (overBudget ? 'budget' : null)
    const contentAvailable = unavailableReason === null
    // 二进制不按 UTF-8 切行算增删：旧实现实测把 2.4MB 的 jar 算成 11537 行；
    // 文本（含超大文本）仍给真实行数。
    const { additions, deletions } =
      unavailableReason === 'binary'
        ? { additions: 0, deletions: 0 }
        : countDiffLines(baseline, newContent)
    // 性质按磁盘现状判断：写空文件 ≠ 删除，只有文件真的不在才算 deleted
    const existsAfter = existsSync(absPath)
    const kind =
      opts?.kindOverride ?? (!existsAfter ? 'deleted' : baseline === null ? 'created' : 'modified')
    recs.set(absPath, {
      oldContent: contentAvailable ? baseline : null,
      newContent: contentAvailable ? newContent : '',
      root,
      additions,
      deletions,
      contentAvailable,
      contentUnavailableReason: unavailableReason ?? undefined,
      renamedFrom: opts?.renamedFrom,
      kind,
    })
    scheduleTrackingFlush(conversationId)

    // 按轮的文件快照（仅在用户本机）：供「回退到某一轮之前」还原文件。
    recordTurnSnapshot(conversationId, root, absPath, oldContent, newContent, existsAfter)
  } catch (e) {
    console.warn('[trackFileChange] failed', e)
  }
}
// ---------------------------------------------------------------------------
// Handler: tracking:begin-turn
// **开始新一轮**：把后续写入绑定到该轮的用户消息 id。
//
// <p>归属只认消息 id，不再靠「发消息前自增的轮号」：那个轮号会因为发送失败、
// 切会话、渲染层按页重算而整体漂移，卡片就挂错轮（或干脆不显示）。</p>
// ---------------------------------------------------------------------------

export async function handleBeginFileTurn(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number,
  userMessageId: number
): Promise<{ ok: boolean; turn: number | null }> {
  if (!Number.isInteger(conversationId) || !Number.isInteger(userMessageId)) {
    return { ok: false, turn: null }
  }
  const tracking = trackingForWrite(conversationId)
  // started 事件之前跑完的写入先存在 pending，这里一次性并入本轮，避免丢记录
  if (tracking.pending.size > 0) {
    const target = recordsOf(tracking, userMessageId)
    for (const [absPath, rec] of Array.from(tracking.pending.entries())) {
      target.set(absPath, rec)
    }
    tracking.pending.clear()
  } else if (!tracking.turns.has(userMessageId)) {
    recordsOf(tracking, userMessageId)
  }
  tracking.currentMessageId = userMessageId
  scheduleTrackingFlush(conversationId)
  return { ok: true, turn: userMessageId }
}

/**
 * Handler: tracking:reset-file-changes
 *
 * **只解绑当前轮**，不动任何历史记录。旧实现的语义是「发新消息前把整份追踪删掉」，
 * 直接导致历史卡片永久消失；现在 reset 与记录归属完全解耦。
 */
export async function handleResetFileChanges(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number
): Promise<{ ok: boolean }> {
  if (!Number.isInteger(conversationId)) return { ok: false }
  // 先取消未落的防抖写：避免它按旧状态写回
  const pending = trackingFlushTimers.get(conversationId)
  if (pending) {
    clearTimeout(pending)
    trackingFlushTimers.delete(conversationId)
  }
  // 读路径（不创建）：重启后内存为空时若新建空容器，下一次落盘会把磁盘历史整份删掉
  const tracking = trackingForRead(conversationId)
  if (tracking) {
    tracking.currentMessageId = null
    // pending 属于「已经放弃的那一轮」：既不归属任何消息，也没有展示位
    tracking.pending.clear()
  }
  return { ok: true }
}

/**
 * Handler: tracking:prune
 *
 * 回退到某轮之前：删掉该轮及之后的所有记录，否则卡片会继续展示已被回退的 diff。
 */
export async function handlePruneFileChanges(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number,
  userMessageId: number
): Promise<{ ok: boolean; removed: number }> {
  if (!Number.isInteger(conversationId) || !Number.isInteger(userMessageId)) {
    return { ok: false, removed: 0 }
  }
  const tracking = trackingForRead(conversationId)
  if (!tracking) return { ok: true, removed: 0 }
  let removed = 0
  const kept: number[] = []
  for (const id of tracking.order) {
    if (id >= userMessageId) {
      if (tracking.turns.delete(id)) removed += 1
    } else {
      kept.push(id)
    }
  }
  tracking.order = kept
  if (tracking.currentMessageId !== null && tracking.currentMessageId >= userMessageId) {
    tracking.currentMessageId = null
  }
  scheduleTrackingFlush(conversationId)
  return { ok: true, removed }
}

/** Handler: tracking:drop —— 删除会话时连带清掉追踪文件（含文件全文）。 */
export async function handleDropFileTracking(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number
): Promise<{ ok: boolean }> {
  if (!Number.isInteger(conversationId)) return { ok: false }
  const timer = trackingFlushTimers.get(conversationId)
  if (timer) {
    clearTimeout(timer)
    trackingFlushTimers.delete(conversationId)
  }
  conversationTracking.delete(conversationId)
  deleteTrackingFile(conversationId)
  return { ok: true }
}

/**
 * 轮末补账：把「git 看得到、内置写文件工具没记」的改动并入本轮记录。
 *
 * <p>来源包括命令行（`run_command` 跑脚本/构建工具）、MCP 工具、以及删除操作：
 * 这些都不经过 write_file/edit_file，追踪侧原本完全看不见，于是「智能体明明改了
 * 文件却不出卡」。现在回合结束时按影子仓库的 numstat 补齐，并且只补没有记录的路径
 * （内置工具记的更准，带正文与精确行数，不能被覆盖）。</p>
 */
export function applyGitTurnChanges(event: TurnCommitEvent): void {
  const { conversationId, messageId, root, changes } = event
  if (!Number.isInteger(conversationId) || !Number.isInteger(messageId)) {
    return
  }
  try {
    const tracking = trackingForWrite(conversationId)
    const existing = tracking.turns.get(messageId)
    // 既没有 git 变更、本轮也没有内置工具记录：无账可补，别凭空建一个空轮
    if (!existing && changes.length === 0) return
    const recs = existing ?? recordsOf(tracking, messageId)
    // 先按磁盘对账：内置工具只在写入瞬间记录，之后被命令行删掉的文件追踪侧看不见
    const reconciled = reconcileRecordsWithDisk(recs)
    let added = 0
    for (const change of changes) {
      // 会话累计条数硬上限：超出就不再补账（已有记录仍然可见，不会因补账反而变少）
      if (convRecordCount(tracking) >= MAX_FILES_PER_CONVERSATION) break
      const absPath = resolve(root, change.path)
      if (recs.has(absPath)) continue
      recs.set(absPath, {
        oldContent: null,
        newContent: '',
        root,
        additions: change.additions,
        deletions: change.deletions,
        // git 只给行数与性质，没有正文：界面据此显示「无内容可预览」，而不是把空串当清空
        contentAvailable: false,
        kind: change.kind,
      })
      added += 1
    }
    if (added > 0 || reconciled > 0) scheduleTrackingFlush(conversationId)
  } catch (e) {
    console.warn('[tracking] 补录 git 变更失败（卡片可能缺少命令行改动）:', e)
  }
}

/**
 * 轮末按磁盘现状对账本轮记录。
 *
 * <p>内置写文件工具只在写入瞬间记录一次，之后由命令行删除（`Remove-Item`、脚本清理、
 * MCP 工具）追踪侧完全看不见：文件已经不在磁盘上了，卡片却仍显示「新增 +N」，
 * 点开还看得到正文。本轮的真实净效果有两种，必须分开处理：</p>
 *
 * <ul>
 *   <li>本轮之前没有、现在也没有 → 净效果为零，删掉这条记录；</li>
 *   <li>本轮之前有、现在没有 → 净效果是被删除，正文清空、行数按删除计。</li>
 * </ul>
 *
 * <p>只在轮末调用（不放进查询路径）：历史轮记录要保持「该轮结束时的样子」，
 * 不能因为用户后来删了文件就把当年那一轮的卡片改写掉。</p>
 *
 * @returns 被修正的记录条数（用于决定是否落盘）
 */
export function reconcileRecordsWithDisk(recs: Map<string, FileChangeRecord>): number {
  let changed = 0
  for (const [absPath, rec] of Array.from(recs.entries())) {
    let exists = true
    try {
      exists = existsSync(absPath)
    } catch {
      // 读状态失败按「还在」处理：宁可多显示一条，也不能把真实改动抹掉
      exists = true
    }
    if (exists) continue
    // 新建后又被删掉 → 整条抹掉；其余改成 deleted。
    // 无正文的记录不能重算删除行数（重算会得到 0），保留写入时的统计。
    const next = resolveDeletedRecord(rec)
    if (next === null) {
      recs.delete(absPath)
      changed += 1
      continue
    }
    if (next !== rec) {
      recs.set(absPath, next)
      changed += 1
    }
  }
  return changed
}

/**
 * 轮末收尾：按磁盘现状对账**当前轮**。
 *
 * <p>为什么不复用轮末 git 补账那条路：补账依赖影子仓库（打包版默认关闭），
 * 而「智能体建了测试脚本、收尾又删掉，卡片不该留痕」与 git 是否可用无关。
 * 渲染层在 done / error 时调一次，拿到的就是本轮净效果。</p>
 */
export async function handleFinalizeFileTurn(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number
): Promise<{ ok: boolean }> {
  if (!Number.isInteger(conversationId)) return { ok: false }
  const tracking = trackingForRead(conversationId)
  if (!tracking) return { ok: true }
  const recs =
    tracking.currentMessageId !== null
      ? tracking.turns.get(tracking.currentMessageId)
      : tracking.pending
  if (!recs || recs.size === 0) return { ok: true }
  const changed = reconcileRecordsWithDisk(recs)
  if (changed > 0) scheduleTrackingFlush(conversationId)
  return { ok: true }
}
/**
 * 把某一轮的记录表转成对外结构。
 *
 * `withContent=false` 时只回元数据（路径 + 行数 + 性质）：by-turn 列表要给每一轮
 * 都生成一份，若带全文，会话轮数越多每次刷新传输量越大（旧实现是 O(N²) 的 IPC 全量重传）。
 * 正文在用户点开某轮 diff 时走 `tracking:get-turn-detail` 单独取。
 */
export function buildSummary(
  conversationId: number,
  map: Map<string, FileChangeRecord> | undefined,
  withContent = true
): FileChangeSummary {
  if (!map || map.size === 0) {
    return {
      conversationId,
      files: [],
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
    }
  }
  const files = Array.from(map.entries()).map(([absPath, rec]) => {
    // 相对路径按「记录该改动时的根」计算，避免切换根后错乱。
    let rel = absPath
    try {
      rel = relative(rec.root, absPath) || absPath
    } catch {
      rel = absPath
    }
    const contentAvailable = rec.contentAvailable !== false
    return {
      path: rel,
      absPath,
      oldContent: withContent && contentAvailable ? rec.oldContent : null,
      newContent: withContent && contentAvailable ? rec.newContent : '',
      additions: rec.additions,
      deletions: rec.deletions,
      kind: rec.kind,
      contentAvailable: withContent && contentAvailable,
      // 只有「确实拿不到正文」时才带原因；withContent=false 是列表场景，界面不读它。
      contentUnavailableReason: withContent && !contentAvailable
        ? rec.contentUnavailableReason
        : undefined,
      renamedFrom: rec.renamedFrom,
    }
  })
  return {
    conversationId,
    files,
    totalFiles: files.length,
    totalAdditions: files.reduce((s, f) => s + f.additions, 0),
    totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
  }
}

// ---------------------------------------------------------------------------
// Handler: tracking:get-file-changes
// 当前轮（最近一次 begin-turn 绑定的消息）的变更汇总，**带正文**。
// 右栏 diff 与「本轮卡片」都用它；历史轮走 by-turn + detail。
// ---------------------------------------------------------------------------

export async function handleGetFileChanges(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number
): Promise<FileChangeSummary> {
  if (!Number.isInteger(conversationId)) return buildSummary(conversationId, undefined)
  const tracking = trackingForRead(conversationId)
  if (!tracking) return buildSummary(conversationId, undefined)
  const map =
    tracking.currentMessageId !== null
      ? tracking.turns.get(tracking.currentMessageId)
      : tracking.pending
  return buildSummary(conversationId, map)
}

/**
 * Handler: tracking:get-file-changes-by-turn
 *
 * 按轮返回**元数据**（userMessageId + 路径/行数），让每轮的卡片挂到对应消息下面。
 * 不再带 old/new 全文：给所有轮都回全文，是 O(N²) 的 IPC 重传（每轮结束都全量再传一次），
 * 内容按需走 `tracking:get-turn-detail`。
 *
 * `legacy` 只带旧的序数轮（升级前的历史数据），渲染层按原口径展示。
 */
export async function handleGetFileChangesByTurn(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number
): Promise<
  Array<{
    userMessageId: number | null
    /** 旧数据的序数轮号；新数据为 null（用 userMessageId 归属）。 */
    turn: number | null
    summary: FileChangeSummary
  }>
> {
  if (!Number.isInteger(conversationId)) return []
  const tracking = trackingForRead(conversationId)
  if (!tracking) return []
  const out: Array<{
    userMessageId: number | null
    turn: number | null
    summary: FileChangeSummary
  }> = []
  for (const userMessageId of tracking.order) {
    const recs = tracking.turns.get(userMessageId)
    if (!recs || recs.size === 0) continue
    out.push({
      userMessageId,
      turn: null,
      summary: buildSummary(conversationId, recs, false),
    })
  }
  for (const [turn, recs] of Array.from(tracking.legacyTurns.entries())) {
    if (recs.size === 0) continue
    out.push({
      userMessageId: null,
      turn,
      summary: buildSummary(conversationId, recs, false),
    })
  }
  return out
}

/** Handler: tracking:get-turn-detail —— 单轮完整汇总（带正文），点开卡片时取。 */
export async function handleGetFileTurnDetail(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number,
  userMessageId: number | null,
  legacyTurn: number | null
): Promise<FileChangeSummary> {
  if (!Number.isInteger(conversationId)) return buildSummary(conversationId, undefined)
  const tracking = trackingForRead(conversationId)
  if (!tracking) return buildSummary(conversationId, undefined)
  const map =
    userMessageId != null
      ? tracking.turns.get(userMessageId)
      : legacyTurn != null
        ? tracking.legacyTurns.get(legacyTurn)
        : tracking.currentMessageId !== null
          ? tracking.turns.get(tracking.currentMessageId)
          : tracking.pending
  return buildSummary(conversationId, map)
}

/**
 * 变更追踪的通道注册：按轮读账（元数据 / 明细）、开轮、剪枝、收尾对账、丢弃。
 * 归属只认消息 id，不认渲染层自增的轮号 —— 那个轮号会因发送失败、切会话、
 * 按页重算而整体漂移，卡片就挂错轮。
 */
export function registerTrackingHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.GET_FILE_CHANGES, handleGetFileChanges)
  ipcMain.handle(IPC_CHANNELS.GET_FILE_CHANGES_BY_TURN, handleGetFileChangesByTurn)
  ipcMain.handle(IPC_CHANNELS.GET_FILE_TURN_DETAIL, handleGetFileTurnDetail)
  ipcMain.handle(IPC_CHANNELS.BEGIN_FILE_TURN, handleBeginFileTurn)
  ipcMain.handle(IPC_CHANNELS.RESET_FILE_CHANGES, handleResetFileChanges)
  ipcMain.handle(IPC_CHANNELS.PRUNE_FILE_CHANGES, handlePruneFileChanges)
  ipcMain.handle(IPC_CHANNELS.FINALIZE_FILE_TURN, handleFinalizeFileTurn)
  ipcMain.handle(IPC_CHANNELS.DROP_FILE_TRACKING, handleDropFileTracking)
}
