/**
 * 命令执行域 —— run_command 的同步/后台两态、进程树回收、git 变更捕获、运行时自动补装。
 *
 * <p>从 `ipc/fileHandlers.ts` 抽出。核心不变量（改动时务必守住）：</p>
 * <ol>
 *   <li><b>同步等待不等于可杀</b>：120 秒到点或 20 秒无新输出都只是「转后台」，
 *       进程继续跑，输出从第一条起就 tee 到临时日志，转后台后 cursor=0 能读全量。</li>
 *   <li><b>回退/关窗必须收敛</b>：cancel 与 will-quit 两条路径都要杀干净进程树，
 *       否则 Electron 退出后留孤儿 node/python。</li>
 *   <li><b>git 捕获只统计本轮</b>：执行前抓基线，执行后做差集，否则用户仓库里
 *       本来就有的未提交文件会被算成本轮产出。</li>
 * </ol>
 */
import type { ChildProcess } from 'child_process'
import { exec, execFile, spawn } from 'child_process'
import type { WriteStream } from 'fs'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync
} from 'fs'
import { open, readFile, stat, unlink } from 'fs/promises'
import { BrowserWindow, app, ipcMain } from 'electron'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { homedir, tmpdir } from 'os'
import { randomUUID } from 'crypto'
import type { ActionProfile, ToolExecutionResult, ToolResultImage } from '../../shared/types'
import { COMMAND_DENIED_PREFIX } from '../../shared/types'
import { authorize, type ScopeCheck } from '../sandbox/authorize'
import { checkPathInScope } from '../sandbox/scopeCheck'
import { actionKeyOf } from '../sandbox/actionProfile'
import { matchFileRule } from '../sandbox/fileRules'
import { findEscapingCommandPaths } from '../sandbox/scan'
import { isTrackableStatus, parsePorcelainZ } from '../ipc/fileChangeUtils'
import {
  issueActionProfile,
  issuedProfileOf,
  registerApproval,
  takeApproval
} from '../sandbox/approvalRegistry'
import { buildCommandEnv } from '../runtimes/env'
import { detectRuntimeHint } from '../runtimes/commandHint'
import { installPython } from '../runtimes/install'
import { probeAll } from '../runtimes/probe'
import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { MAX_TRACKED_FILE_CHARS, trackFileChange } from '../tracking/fileChanges'
import {
  MAX_OUTPUT_CHARS,
  clampOutput,
  decodeFileText,
  decodeOutput,
  isLikelyBinary,
  safeExecute,
  validateNonEmptyString
} from './common'
import { findRulePathsInCommand } from '../sandbox/ruleScan'
import { preApprovalOf } from './approval'
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_TASK_WAIT_MS,
  MAX_COMMAND_TIMEOUT_MS,
  MAX_TASK_WAIT_MS,
  MIN_COMMAND_TIMEOUT_MS,
  MIN_TASK_WAIT_MS,
  clampCommandTimeout,
  clampTaskWait
} from './limits'
import {
  isInsideRoot,
  normalizeForCompare,
  resolveInProject,
  resolveRootForConversation
} from '../workspace/scope'

/**
 * 连续多久没有新输出就把等待转后台（用户指定 20 秒）。
 *
 * <p>比业界常见的 120 秒灵敏：`npm install` / `gradle` 下载依赖时的静默会提前
 * 转后台，代价是多一轮 LLM 调用，换来的是用户不会长时间盯着转圈。</p>
 */
const SYNC_SILENCE_BACKGROUND_MS = 20_000

/** 后台任务并发上限。同步任务不计入——它返回时就把名额还回去了。 */
const MAX_BACKGROUND_TASKS_PER_CONVERSATION = 3
const MAX_BACKGROUND_TASKS_GLOBAL = 6

/** 后台任务总时长兜底（30 分钟）。安全网，正常命令不会跑到这里。 */
const BACKGROUND_TASK_MAX_MS = 30 * 60_000

/** 单任务日志上限：超过就停止写入并追加说明，任务继续跑。 */
const MAX_TASK_LOG_BYTES = 20 * 1024 * 1024

/**
 * 已结束任务最多保留多少个（按结束时间 LRU 淘汰更早的）。
 *
 * <p><b>为什么不用"保留 N 分钟"</b>：2026-10-26 的 15 分钟长任务实测暴露了分钟数的问题——
 * 主任务跑 900 秒期间起的短任务（180 秒）在 10 分钟保留期到点被清理，等主任务结束再回头取，
 * 拿到「任务不存在」，一次正常的回看被判成工具失败。分钟数无论取多少都只是"下一个会被踩中的长度"。</p>
 *
 * <p>对照业界（2026-10 查证）：Claude Code 的后台任务由 `/tasks` 列出、**随会话存活**，
 * 公开文档里没有任何墙钟过期时间；Trae / WorkBuddy 的公开文档同样不发布保留时长。
 * 也就是说业界口径是「与会话同生命周期 + 按资源淘汰」，而不是凭一个分钟数猜。
 * 这里据此改为：**会话内一直可读**，只在已结束任务超过 {@link MAX_RETAINED_FINISHED_TASKS}
 * 个时，按结束时间淘汰最老的（日志文件一并删除）。内存与磁盘都由数量封顶，不靠时间。</p>
 */
const MAX_RETAINED_FINISHED_TASKS = 20

/** 启动时清理上次会话遗留的日志：只删超过这个年龄的文件，避免崩溃残留无限堆积。 */
const STALE_TASK_LOG_MAX_AGE_MS = 24 * 60 * 60_000

/**
 * 单次取输出读取的最大字节数。
 *
 * <p>必须与 {@link MAX_OUTPUT_CHARS} 对齐（均按字节读、再按字符裁）：读得比交付上限多，
 * 就意味着一部分字节既没返回给模型、`nextCursor` 又已经越过它 —— 内容是静默丢失的。</p>
 */
const MAX_TASK_READ_BYTES = 50_000

/**
 * 日志触顶后的说明：告诉模型后续输出已丢。
 *
 * <p>措辞不能带任何"实时状态"断言（曾写「任务仍在运行」）：这句话是在写入 20MB
 * 的那一刻落盘的，等模型读到它时任务往往已经 `exited`，实测就出现了「提示说还在跑、
 * `status` 却是 exited」的矛盾。状态一律以返回体的 `status` 字段为准。</p>
 */
const TASK_LOG_TRUNCATE_NOTICE =
  `\n[输出超过 ${Math.round(MAX_TASK_LOG_BYTES / 1024 / 1024)}MB 上限，后续输出已丢弃；任务状态以 status 字段为准]\n`

/**
 * 后端审批（`agent_request_approval`）的等待时长**不再在这里写死**。
 *
 * 它由服务端 `agent.approval.timeout-seconds` 决定，客户端通过 `GET /api/agent/policy`
 * 读取后展示（见 renderer 的 services/policy.ts）。此前这里有一个常量 300 直接塞进
/**
 * 同步阶段在内存里保留的输出上限（4MB，stdout + stderr 合计）。
 *
 * <p>改用 `spawn` 后它不再具备「超了就杀进程」的能力——超过这个量只是不再往
 * 内存副本里追加（日志文件里仍然全量保留，直到 20MB）。保留它是因为同步返回值
 * 要经历「解码 → JSON → IPC 结构化克隆 → 渲染层解析」，几 MB 的文本峰值能到几百 MB，
 * 正是「输出一长就把窗口卡崩」的来源。</p>
 */
const MAX_COMMAND_BUFFER = 4 * 1024 * 1024

/**
 * 主进程硬校验：拒绝明显破坏性的系统命令，防止被渲染页或提示注入诱导执行。
 * 只拦截整条命令里的高危系统操作，不误伤 `rm`、`git`、`npm run format` 等常规开发命令。
 * 命中任一规则即抛错，命令不会被执行。作为 authorize（限 cwd）之外的兜底。
 */
export function assertCommandSafe(command: string): void {
  // 关机/重启/断电：容忍 `sudo` 前缀、可执行文件全路径与 `.exe` 后缀。
  const shutdownCmd =
    /(^|[\s;&|"'`])(?:sudo\s+)?(?:[^\s;&|"'`]*[\\/])?(?:shutdown|reboot|halt|poweroff)(?:\.exe)?(?:[\s;&|"'`]|$)/i
  // PowerShell 侧的关机/重启 cmdlet。
  const psShutdown = /(^|[\s;&|"'`])(?:stop-computer|restart-computer)\b/i
  // 分区/磁盘/引导/进程树：整词匹配，允许全路径与 `.exe`。
  const diskCmd =
    /(^|[\s;&|"'`])(?:sudo\s+)?(?:[^\s;&|"'`]*[\\/])?(?:mkfs(?:\.\w+)?|fdisk|parted|diskpart|bcdedit|taskkill)(?:\.exe)?(?:[\s;&|"'`]|$)/i
  // 格式化：必须跟盘符，避免误伤 `npm run format` / `prettier --format`。
  const formatCmd = /(^|[\s;&|"'`])format(?:\.com|\.exe)?\s+[a-z]:/i
  // 注册表/卷影副本删除。
  const regDelete = /(^|[\s;&|"'`])reg(?:\.exe)?\s+delete\b/i
  const vssDelete = /(^|[\s;&|"'`])vssadmin(?:\.exe)?\s+delete\b/i
  /**
   * 整盘 / 系统盘根级别的删除：`del /q C:\`、`rd /s /q C:\*` 这类才是硬拒对象。
   *
   * <p>此前规则是「只要带 /q 或 /s 就拒」，连项目目录里清自己的临时文件也一并拒掉 ——
   * 智能体只能绕道 python `shutil` 去删，用户还得看一条刺眼的红字。项目内删除本就是
   * 正常开发操作，是否越界由 `authorize` 统一判定（越界会弹一次确认），不该一刀切。</p>
   */
  const driveRootDelete =
    /(^|[\s;&|"'`])(?:del|rd|rmdir)(?:\.exe)?\b[^\n]*\s(?:["']?[a-z]:[\\/](?:\*[^\s"']*)?["']?)\s*(?:$|[;&|])/i
  if (
    shutdownCmd.test(command) ||
    psShutdown.test(command) ||
    diskCmd.test(command) ||
    formatCmd.test(command) ||
    regDelete.test(command) ||
    vssDelete.test(command) ||
    driveRootDelete.test(command)
  ) {
    throw new Error(`${COMMAND_DENIED_PREFIX}：不允许执行高危系统命令（关机/分区/格式化/整盘删除等）`)
  }

  // 根目录破坏性操作或原始磁盘写入（容忍引号包裹的 `/`、`/*`）。
  const rootFs =
    /(?:\brm\s+(?:-[^\s;]*[rf][^\s;]*\s+)+(?:["']?(?:\/|\/\*)["']?\s*$)|\bchmod\s+-R\s+777\s+["']?\/|dd\s+if=[^\s]+\s+of=\/dev\/|:\(\)\{)/i
  if (rootFs.test(command)) {
    throw new Error(`${COMMAND_DENIED_PREFIX}：不允许根目录/原始磁盘等破坏性操作`)
  }

  // 下载并直接管道执行远程脚本（bash/sh/zsh/dash、iex）。
  const remoteScript =
    /\b(?:curl|wget|iwr|invoke-webrequest)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:iwr|invoke-webrequest)\b[^\n]*\|\s*(?:iex|invoke-expression)\b|\b(?:curl|wget|iwr)\b[^\n]*\.(?:sh|ps1)\b[^\n]*(?:;|&&|\|\|)\s*(?:sudo\s+)?(?:(?:ba|z|da)?sh|powershell|pwsh|iex)\b/i
  if (remoteScript.test(command)) {
    throw new Error(`${COMMAND_DENIED_PREFIX}：不允许直接执行网络下载的脚本`)
  }
}
// ---------------------------------------------------------------------------
// Handler: tool:run-command
// ---------------------------------------------------------------------------

export interface ExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
  /** 结束方式：正常退出 / 用户终止 / 总时长兜底。 */
  status: CommandTaskStatus
  /** 仅在同步输出被截断时给出：模型可据此从完整日志里续读。 */
  taskId?: string
}

/**
 * 结束命令及其派生进程：Windows 先礼后兵（`taskkill /T` → 500ms → `/T /F`），
 * 其他平台结束整个进程组（SIGTERM → 500ms → SIGKILL）。
 *
 * <p>两阶段的意义：先给 shell 一个正常收尾的机会，避免子进程正在写盘时被硬切，
 * 留下半个 `dist/` 或半装的 `node_modules`；500ms 后仍在的才强杀。</p>
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid == null) return
  if (process.platform === 'win32') {
    try {
      exec(`taskkill /pid ${pid} /T`, () => {})
      setTimeout(() => {
        try {
          exec(`taskkill /pid ${pid} /T /F`, () => {})
        } catch {
          child.kill('SIGKILL')
        }
      }, 500).unref()
    } catch {
      child.kill('SIGKILL')
    }
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // 已经退出，无需再补刀
      }
    }, 500).unref()
  } catch {
    child.kill('SIGKILL')
  }
}

// ---------------------------------------------------------------------------
// 运行中命令注册表（取消链路）
//
// 用途：用户「停止任务」或「关闭窗口」时，把该会话还在跑的命令整组杀掉。
// 没有它，用户点停止只断得掉 SSE 流，主进程里的 shell 子进程会一路跑到
// 自然结束或超时（最长 10 分钟），关窗时更会随主进程一起变成孤儿。
//
// 为什么按 conversationId 分组：取消的语义是「中止这个会话的这一回合」，
// 而同一会话同时只有一个流式回合、工具串行执行，会话粒度恰好且不易泄漏。
// ---------------------------------------------------------------------------

/** 一条在跑命令的登记项。cancelled 是可变标记：kill 时置位，exec 回调据此区分死因。 */
export interface RunningCommandEntry {
  child: ChildProcess
  cancelled: { value: boolean }
}

/** 会话 → 该会话全部在跑命令。 */
const runningCommands = new Map<number, Set<RunningCommandEntry>>()

/**
 * 会话 → 取消代际。用户每次「停止」都会自增，与「当前有没有在跑的命令」无关。
 *
 * <p>为什么需要它：命令从 IPC 受理到真正 spawn 之间隔着若干 await（解析沙箱根、
 * realpath、越界确认对话框），这段时间它还没进 runningCommands，仅靠「枚举在跑的子进程」
 * 的取消链路看不到它 —— 用户点了停止，这条命令照样会启动。代际把「取消」变成一次单调的
 * 意图记录：准入时快照代际，spawn 前比对，不一致就不再启动。</p>
 */
const cancelGenerationByConversation = new Map<number, number>()

export function currentCancelGeneration(conversationId: number | undefined): number {
  if (typeof conversationId !== 'number') return 0
  return cancelGenerationByConversation.get(conversationId) ?? 0
}

export function registerRunningCommand(
  conversationId: number | undefined,
  entry: RunningCommandEntry
): void {
  if (typeof conversationId !== 'number') return
  const set = runningCommands.get(conversationId) ?? new Set<RunningCommandEntry>()
  set.add(entry)
  runningCommands.set(conversationId, set)
}

export function unregisterRunningCommand(
  conversationId: number | undefined,
  entry: RunningCommandEntry
): void {
  if (typeof conversationId !== 'number') return
  const set = runningCommands.get(conversationId)
  if (!set) return
  set.delete(entry)
  if (set.size === 0) runningCommands.delete(conversationId)
}

/**
 * 杀掉某会话全部在跑命令（用户取消回合时调用）。返回实际击杀数量，
 * 0 = 该会话当前没有在跑的命令（正常：回合可能正卡在 LLM 流或审批上）。
 */
export function killRunningCommandsForConversation(conversationId: number): number {
  // 无论当前有没有在跑的命令，都推进取消代际：让「已准入但尚未 spawn」的命令也能被这次取消命中。
  cancelGenerationByConversation.set(
    conversationId,
    currentCancelGeneration(conversationId) + 1
  )
  const set = runningCommands.get(conversationId)
  if (!set || set.size === 0) return 0
  let killed = 0
  for (const entry of Array.from(set)) {
    entry.cancelled.value = true
    killProcessTree(entry.child)
    killed++
  }
  return killed
}

/**
 * 兜底：杀掉所有会话的全部在跑命令（应用退出 / 渲染进程崩溃时调用）。
 * 这两条路径都不该留下孤儿进程 —— 关窗确认流程可能被用户拒绝，
 * 但 will-quit 是进程生命的最后时刻，无论用户点没点确认都必须收敛。
 */
export function killAllRunningCommands(): number {
  let killed = 0
  for (const conversationId of Array.from(runningCommands.keys())) {
    killed += killRunningCommandsForConversation(conversationId)
  }
  return killed
}
// ---------------------------------------------------------------------------
// 命令任务内核：同步等待 → 后台任务 → 增量取输出
//
// 三条设计约束，缺一条都不成立：
// 1. 用 spawn 而不是 exec：exec 要攒完才返回，看不到中间输出，而「20 秒无新输出
//    就转后台」必须能看到输出；exec 的 maxBuffer 超限还会直接杀进程。
// 2. 输出从第一条起就 tee 到 %TEMP%\nova-tasks\<taskId>.log：转后台后 cursor=0
//    能读到全量，否则同步阶段那 20 秒的输出会被永久丢掉。
// 3. 同步等待到期/静默只是「不再等」，绝不等同于「杀进程」。杀进程只发生在
//    1800s 兜底、kill_task、会话取消这三条路径上。
// ---------------------------------------------------------------------------

export type CommandTaskStatus = 'running' | 'exited' | 'timeout' | 'killed'

export interface CommandTask {
  taskId: string
  child: ChildProcess
  conversationId?: number
  logPath: string
  logStream: WriteStream
  bytesWritten: number
  logTruncated: boolean
  status: CommandTaskStatus
  exitCode: number | null
  /** 是否按后台任务对待（background=true 或已被转后台）。 */
  background: boolean
  spawnFailed: boolean
  finished: boolean
  startedAt: number
  /** 最后一次有新输出的时间，20 秒静默判定用它。 */
  lastOutputAt: number
  /** 同步返回用的内存副本（有上限）；转后台后的读取走日志文件。 */
  syncStdout: Buffer[]
  syncStderr: Buffer[]
  syncBytes: number
  syncTruncated: boolean
  /** 有新输出/结束时唤醒等待者（同一任务同时只有一个等待者）。 */
  wake?: () => void
  maxTimer?: NodeJS.Timeout
  /** 结束时刻，供「已结束任务按时间淘汰」使用。 */
  finishedAt?: number
  /** 结束后的副作用（如工作区变更捕获），异常不影响收尾。 */
  afterExit?: () => void
  cancelEntry: RunningCommandEntry
}

const commandTasks = new Map<string, CommandTask>()

/**
 * 释放同步阶段的内存副本。
 *
 * <p>同步结果只在「正常等到结束」那一次用得上：转后台后读的是日志文件，所以一旦转后台
 * （或结果已经交付完）这些 Buffer 就是纯占位——单个任务最多 4MB，保留 20 个就是 80MB。</p>
 */
export function clearSyncBuffers(task: CommandTask): void {
  task.syncStdout.length = 0
  task.syncStderr.length = 0
  task.syncBytes = 0
}

/**
 * 已结束任务超过上限时，按结束时间淘汰最老的（连同日志文件）。
 *
 * <p>只淘汰 `finished` 的任务：正在跑的任务不能因为"活得久"被拿走。</p>
 */
export function evictFinishedTasks(): void {
  const finished = Array.from(commandTasks.values())
    .filter((t) => t.finished)
    .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
  const excess = finished.length - MAX_RETAINED_FINISHED_TASKS
  for (let i = 0; i < excess; i++) {
    const stale = finished[i]
    commandTasks.delete(stale.taskId)
    clearSyncBuffers(stale)
    rmSync(stale.logPath, { force: true })
  }
}

/** 启动清理：删掉上次会话遗留的过期日志（崩溃残留不会无限堆积）。 */
export function pruneStaleTaskLogs(): void {
  const dir = join(tmpdir(), 'nova-tasks')
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  const cutoff = Date.now() - STALE_TASK_LOG_MAX_AGE_MS
  for (const name of entries) {
    const filePath = join(dir, name)
    try {
      if (statSync(filePath).mtimeMs < cutoff) rmSync(filePath, { force: true })
    } catch {
      // 单个文件清理失败不影响启动
    }
  }
}

export function wakeTask(task: CommandTask): void {
  const wake = task.wake
  task.wake = undefined
  wake?.()
}

/** 等下一次输出/结束，最多等 waitMs（到期也正常返回，不抛错）。 */
export function nextTaskEvent(task: CommandTask, waitMs: number): Promise<void> {
  if (task.finished) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      task.wake = undefined
      resolve()
    }, Math.max(10, waitMs))
    task.wake = () => {
      clearTimeout(timer)
      resolve()
    }
  })
}

export function backgroundTaskCount(conversationId?: number): { global: number; local: number } {
  let global = 0
  let local = 0
  for (const task of Array.from(commandTasks.values())) {
    if (!task.background || task.finished) continue
    global++
    if (typeof conversationId === 'number' && task.conversationId === conversationId) local++
  }
  return { global, local }
}

/**
 * 追加「输出超过上限」的说明，并把它的字节数记进 {@link CommandTask.bytesWritten}。
 *
 * <p>必须记账：`bytesWritten` 是 `get_task_output` 的读取边界（`size`），漏记这段说明
 * 就等于文件里明明有 73 字节提示、API 却认为日志已经读到底 —— 实测表现为
 * `cursor=20971520` 传进去只拿到空串、`nextCursor` 纹丝不动，提示永远读不到。</p>
 */
export function appendTruncateNotice(task: CommandTask): void {
  task.logStream.write(TASK_LOG_TRUNCATE_NOTICE)
  task.bytesWritten += Buffer.byteLength(TASK_LOG_TRUNCATE_NOTICE)
}

/** 收一条输出：先落日志（全量，20MB 封顶），再追加内存副本（4MB 封顶）。 */
export function appendTaskOutput(task: CommandTask, chunk: Buffer, isStderr: boolean): void {
  if (task.finished || chunk.length === 0) return
  task.lastOutputAt = Date.now()

  if (!task.logTruncated) {
    const remain = MAX_TASK_LOG_BYTES - task.bytesWritten
    if (remain > 0) {
      const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk
      task.logStream.write(slice)
      task.bytesWritten += slice.length
      if (slice.length < chunk.length) {
        task.logTruncated = true
        appendTruncateNotice(task)
      }
    } else {
      task.logTruncated = true
      appendTruncateNotice(task)
    }
  }

  // 后台任务不需要内存副本：取输出一律读日志文件，留着只是白占内存。
  if (!task.background && task.syncBytes < MAX_COMMAND_BUFFER) {
    const remain = MAX_COMMAND_BUFFER - task.syncBytes
    const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk
    ;(isStderr ? task.syncStderr : task.syncStdout).push(slice)
    task.syncBytes += slice.length
    if (slice.length < chunk.length) task.syncTruncated = true
  } else {
    task.syncTruncated = true
  }

  wakeTask(task)
}

/** 启动一条命令任务（立即 spawn）。同步/后台的差别只在调用方怎么等它。 */
export function startCommandTask(
  command: string,
  cwd: string | undefined,
  conversationId: number | undefined,
  background: boolean
): CommandTask {
  const taskId = randomUUID()
  const tasksDir = join(tmpdir(), 'nova-tasks')
  mkdirSync(tasksDir, { recursive: true })
  const logPath = join(tasksDir, `${taskId}.log`)
  const logStream = createWriteStream(logPath, { flags: 'w' })

  // Windows：前置 `chcp 65001` 把 cmd 会话的输出码页切到 UTF-8，避免中文输出乱码；
  // 输出仍按原始 Buffer 收集，交由 decodeOutput 做编码探测，兼容固定 GBK 输出的工具。
  // stdin 用 ignore：交互式反问会无限期挂住，而这类命令应当转后台而非阻塞回合。
  const effectiveCommand =
    process.platform === 'win32' ? `chcp 65001>nul & ${command}` : command

  const child = spawn(effectiveCommand, {
    cwd,
    shell: true,
    detached: process.platform !== 'win32',
    env: buildCommandEnv(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })

  const startedAt = Date.now()
  const cancelEntry: RunningCommandEntry = { child, cancelled: { value: false } }
  const task: CommandTask = {
    taskId,
    child,
    conversationId,
    logPath,
    logStream,
    bytesWritten: 0,
    logTruncated: false,
    status: 'running',
    exitCode: null,
    background,
    spawnFailed: false,
    finished: false,
    startedAt,
    lastOutputAt: startedAt,
    syncStdout: [],
    syncStderr: [],
    syncBytes: 0,
    syncTruncated: false,
    cancelEntry
  }
  commandTasks.set(taskId, task)
  // 登记进会话注册表：转后台后仍留在这里，这样「停止回合」也能把它一起杀掉。
  registerRunningCommand(conversationId, cancelEntry)

  // 写流必须有 error 监听：磁盘满 / 权限问题时未处理的 'error' 会直接打崩主进程。
  // 出错就当作「日志已不可用」，任务本身继续跑，取输出走空快照。
  logStream.on('error', () => {
    task.logTruncated = true
  })

  child.stdout?.on('data', (chunk: Buffer) => appendTaskOutput(task, chunk, false))
  child.stderr?.on('data', (chunk: Buffer) => appendTaskOutput(task, chunk, true))
  // 管道被销毁时（进程树被强杀）会发 error；忽略即可，收尾由 exit/close 负责。
  child.stdout?.on('error', () => {})
  child.stderr?.on('error', () => {})

  child.once('error', (err: Error) => {
    task.spawnFailed = true
    appendTaskOutput(task, Buffer.from(`\n[命令启动失败: ${err.message}]\n`, 'utf-8'), true)
    finalizeTask(task, null, null)
  })

  child.on('exit', (code, signal) => {
    // 孙进程可能持有 stdio 句柄，导致 'close' 迟迟不来；兜底 2 秒强制收尾。
    setTimeout(() => {
      if (!task.finished) finalizeTask(task, code, signal)
    }, 2_000).unref()
  })
  child.on('close', (code, signal) => finalizeTask(task, code, signal))

  // 后台总时长兜底：安全网，正常命令不会跑到这里。
  task.maxTimer = setTimeout(() => killTaskProcess(task, 'timeout'), BACKGROUND_TASK_MAX_MS)
  task.maxTimer.unref()

  return task
}

/** 收尾：状态定稿、写结束说明、关日志、注销注册表、保留一段可读窗口。 */
export function finalizeTask(
  task: CommandTask,
  code: number | null,
  signal: NodeJS.Signals | null
): void {
  if (task.finished) return
  task.finished = true
  if (task.status === 'running') task.status = 'exited'
  task.exitCode = code

  if (task.maxTimer) clearTimeout(task.maxTimer)
  unregisterRunningCommand(task.conversationId, task.cancelEntry)

  // 结束说明：模型与卡片都靠它区分「正常结束 / 用户中断 / 超时 / 启动失败」。
  let note = ''
  if (task.status === 'timeout') note = '\n[Process terminated: timeout]\n'
  else if (task.status === 'killed') note = '\n[Process terminated: user cancelled]\n'
  else if (signal) note = `\n[Process terminated: ${signal}]\n`
  if (note && !task.logTruncated) {
    task.logStream.write(note)
    task.bytesWritten += Buffer.byteLength(note)
  }
  task.logStream.end()

  wakeTask(task)
  try {
    task.afterExit?.()
  } catch {
    // 变更追踪失败不影响任务收尾
  }

  // 不按分钟数过期：任务记录随会话存活，只在已结束任务超过上限时按时间淘汰最老的。
  // 依据见 MAX_RETAINED_FINISHED_TASKS 的注释（分钟数只是「下一个会被踩中的长度」）。
  task.finishedAt = Date.now()
  evictFinishedTasks()
}

/** 主动终止：先定状态再杀（避免 close 回调把状态写回 exited）。 */
export function killTaskProcess(task: CommandTask, reason: 'timeout' | 'killed'): void {
  if (task.finished || task.status !== 'running') return
  task.status = reason
  task.cancelEntry.cancelled.value = reason === 'killed'
  killProcessTree(task.child)
  // 进程已不存在（或 taskkill 无响应）时兜底收尾，别让任务永远停在 running。
  setTimeout(() => {
    if (!task.finished) finalizeTask(task, null, null)
  }, 3_000).unref()
}

/**
 * 等同步阶段的结局：正常结束，或转后台（静默 20 秒 / 超过同步外框）。
 * 返回 'background' 只表示「不再等」，进程仍在跑。
 */
export async function waitForCommandOutcome(
  task: CommandTask,
  syncWindowMs: number
): Promise<'exited' | 'background'> {
  const deadline = task.startedAt + syncWindowMs
  while (!task.finished) {
    if (task.background) return 'background'
    const now = Date.now()
    if (now - task.lastOutputAt >= SYNC_SILENCE_BACKGROUND_MS) return 'background'
    if (now >= deadline) return 'background'
    const wakeAt = Math.min(deadline, task.lastOutputAt + SYNC_SILENCE_BACKGROUND_MS)
    await nextTaskEvent(task, wakeAt - now)
  }
  return 'exited'
}

/** 同步返回结果：stdout/stderr 分开（内存副本），附带状态与退出码。 */
export function buildExecResult(task: CommandTask): ExecResult {
  const rawStdout = decodeOutput(Buffer.concat(task.syncStdout), task.syncTruncated)
  const rawStderr = decodeOutput(Buffer.concat(task.syncStderr), task.syncTruncated)
  // 交付层被裁剪（单路上限）与内存层被裁剪（4MB）都要给 taskId：
  // 两种情况下完整内容都还躺在日志里，没有 id 就等于告诉模型「这条信息你取不到」。
  const clipped = rawStdout.length > MAX_OUTPUT_CHARS || rawStderr.length > MAX_OUTPUT_CHARS
  const stdout = clampOutput(rawStdout)
  let stderr = clampOutput(rawStderr)
  if (task.syncTruncated) {
    stderr +=
      `\n[同步阶段输出超过 ${Math.round(MAX_COMMAND_BUFFER / 1024 / 1024)}MB，已截断；` +
      `完整输出在任务日志里，用 get_task_output(taskId="${task.taskId}", cursor=0) 读取]`
  } else if (clipped) {
    stderr +=
      `\n[单路输出超过 ${MAX_OUTPUT_CHARS} 字符，已截断；` +
      `完整输出在任务日志里，用 get_task_output(taskId="${task.taskId}", cursor=0) 读取]`
  }
  // 结果已交付，内存副本可以释放：之后要再取就按 cursor 读日志文件。
  clearSyncBuffers(task)
  return {
    stdout,
    stderr,
    exitCode: task.exitCode,
    status: task.status,
    ...(task.syncTruncated || clipped ? { taskId: task.taskId } : {})
  }
}

/** 从日志读一段：不传 cursor 时给尾部窗口，传了就只读增量。 */
export async function readTaskLog(
  task: CommandTask,
  cursor: number | undefined
): Promise<{ text: string; nextCursor: number; clipped: boolean }> {
  const size = task.bytesWritten
  const start =
    cursor === undefined ? Math.max(0, size - MAX_TASK_READ_BYTES) : Math.min(Math.max(0, cursor), size)
  const len = Math.min(size - start, MAX_TASK_READ_BYTES)
  if (len <= 0) return { text: '', nextCursor: start, clipped: false }

  const handle = await open(task.logPath, 'r').catch(() => null)
  // 日志流是异步 open 的：spawn 后立刻取输出时文件可能还没建出来，此时返回空快照，
  // 而不是把一次正常的首次轮询报成工具错误。
  if (!handle) return { text: '', nextCursor: start, clipped: false }
  try {
    const buf = Buffer.alloc(len)
    const { bytesRead } = await handle.read(buf, 0, len, start)
    const clipped = bytesRead < size - start
    return {
      text: clampOutput(decodeOutput(buf.subarray(0, bytesRead), clipped)),
      nextCursor: start + bytesRead,
      clipped
    }
  } finally {
    await handle.close()
  }
}

/** 转后台 / 主动后台时返回给模型的结果：仍在跑，并给出取输出的用法。 */
export async function backgroundPayload(task: CommandTask): Promise<Record<string, unknown>> {
  const snapshot = await readTaskLog(task, undefined)
  return {
    status: 'running',
    taskId: task.taskId,
    pid: task.child.pid ?? null,
    logPath: task.logPath,
    stdout: snapshot.text,
    stderr: '',
    exitCode: null,
    nextCursor: snapshot.nextCursor,
    runningMs: Date.now() - task.startedAt,
    hint:
      '命令仍在后台运行，未结束。用 get_task_output(taskId, waitMs, cursor) 继续获取输出；' +
      '也可以先执行其它步骤，任务结束后输出仍可读取一段时间。不要原样重复执行同一条命令。'
  }
}

export async function handleGetTaskOutput(
  _event: Electron.IpcMainInvokeEvent,
  taskId: string,
  waitMs?: number,
  cursor?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const task = commandTasks.get(taskId)
    if (!task) {
      throw new Error(
        `任务 ${taskId} 不存在（本次会话只保留最近 ${MAX_RETAINED_FINISHED_TASKS} 个已结束任务，` +
          `更早的已被淘汰；客户端重启也会清空），请重新执行命令`
      )
    }

    const wait = clampTaskWait(waitMs)
    const from =
      typeof cursor === 'number' && Number.isFinite(cursor) && cursor >= 0
        ? Math.floor(cursor)
        : undefined
    const deadline = Date.now() + wait
    // 没有 cursor 时的「基线」取调用那一刻的字节数：之后只要还没产出新内容，
    // 就按 waitMs 等下去。否则首轮不带 cursor 会立刻返回空快照 —— 模型会误以为
    // 「等过了就是这么空」，从而不再轮询，静默长任务直接被放弃。
    const baseline = from === undefined ? task.bytesWritten : from

    // 有新增就立刻返回；没有就等到有新增、任务结束或 waitMs 到期——到期不是失败。
    while (true) {
      if (task.bytesWritten > baseline || task.finished) break
      const remain = deadline - Date.now()
      if (remain <= 0) break
      await nextTaskEvent(task, Math.min(remain, 200))
    }

    const snapshot = await readTaskLog(task, from)
    return JSON.stringify({
      status: task.status,
      exitCode: task.exitCode,
      output: snapshot.text,
      nextCursor: snapshot.nextCursor,
      truncated: task.logTruncated || snapshot.clipped,
      runningMs: Date.now() - task.startedAt
    })
  })
}

export async function handleKillTask(
  _event: Electron.IpcMainInvokeEvent,
  taskId: string
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const task = commandTasks.get(taskId)
    if (!task) throw new Error(`任务 ${taskId} 不存在或已过期`)

    if (!task.finished) {
      killTaskProcess(task, 'killed')
      // 最多等 3 秒收尾，保证返回时状态已确定，而不是含糊的「正在杀」。
      const deadline = Date.now() + 3_000
      while (!task.finished && Date.now() < deadline) {
        await nextTaskEvent(task, 200)
      }
    }

    const snapshot = await readTaskLog(task, undefined)
    return JSON.stringify({
      status: task.status,
      exitCode: task.exitCode,
      output: snapshot.text,
      nextCursor: snapshot.nextCursor
    })
  })
}

/**
 * 「缺 Python 就自己装」的一次性闸门。
 *
 * <p>产品决策（2026-10-24）：<b>不询问用户</b>，环境正常时完全不动作；
 * 只有命令因为缺 Python 跑不起来，才在后台补装并自动重试一次。</p>
 *
 * <p>三道保险，缺一不可：</p>
 * <ol>
 *   <li>只尝试一次（进程生命周期内）——防止"装失败 → 重试 → 又装"的循环；</li>
 *   <li>只挑 python —— java/node 不在自动补装范围（java 明确不支持，node 用 Electron 内置）；</li>
 *   <li>只在探测确认"当前没有可用 Python"时动手 —— 已有 system/managed 就不碰。</li>
 * </ol>
 */
let pythonAutoProvisioned = false

export function shouldAutoProvisionPython(): boolean {
  if (pythonAutoProvisioned) return false
  const status = probeAll().runtimes.python.status
  // 只有"确实没有可用 Python"才补装。system 说明用户有环境（哪怕命令失败是别的原因），
  // managed 说明已经装过——这两种都不该再下载 21MB。
  return status === 'missing' || status === 'broken'
}

/**
 * 后台补装 Python，并把它自己的进度推给渲染层。
 *
 * <p>注意这里<b>不等待用户点击</b>：命令已经失败了，等下去只会让任务链断掉。
 * 装完由调用方重试原命令。</p>
 */
export async function autoProvisionPython(event: Electron.IpcMainInvokeEvent): Promise<boolean> {
  pythonAutoProvisioned = true
  try {
    const res = await installPython({
      onProgress: (p) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send(IPC_CHANNELS.RUNTIME_INSTALL_PROGRESS, p)
        }
      }
    })
    return res.ok
  } catch {
    return false
  }
}


export async function handleRunCommand(
  event: Electron.IpcMainInvokeEvent,
  command: string,
  cwd?: string,
  conversationId?: number,
  timeoutMs?: number,
  background?: boolean
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(command, 'command')
    if (err) throw new Error(err)

    // 主进程侧硬校验：拦截高危/破坏性命令（独立于前端，作为攻击面兜底）。
    assertCommandSafe(command)

    // 取消可能发生在「准备阶段」（解析沙箱根、realpath、越界确认对话框都是 await）：
    // 准入时快照取消代际，spawn 前比对一次，用户已停止则这条命令不再启动。
    const admittedGeneration = currentCancelGeneration(conversationId)

    const root = await resolveRootForConversation(conversationId)
    const window = BrowserWindow.fromWebContents(event.sender)

    // cwd 归一：相对路径按根解析，再解析为真实路径；校验与执行共用同一路径，
    // 避免"按根校验、却按 process.cwd() 执行"的不一致。
    const rawCwd =
      cwd && cwd.trim() ? (isAbsolute(cwd) ? cwd : resolve(root, cwd)) : root
    const cwdCheck = await checkPathInScope(root, rawCwd, 'command')

    // 待授权的越界点汇总为一批，交给 authorize 一次判定（最多只弹一个确认框）。
    const checks: ScopeCheck[] = [{ target: rawCwd, kind: 'command' }]
    // 命令串里的路径也要受沙箱约束（cwd 合规不代表命令内容不越界）。cwd 本身越界时
    // 不再按越界 cwd 解析相对路径，避免把同一次越界重复计入。
    if (!cwdCheck.error) {
      const findings = await findEscapingCommandPaths(command, cwdCheck.safePath, root)
      for (const f of findings) {
        checks.push(
          f.reason === 'out-of-scope'
            ? {
                target: f.target,
                kind: 'command',
                denyMessage:
                  `${COMMAND_DENIED_PREFIX}：包含沙箱范围外的路径「${f.target}」。` +
                  `只能访问当前工作目录内的文件，请改用目录内的相对路径；` +
                  `读文件也可改用 read_file 工具并传相对路径。`
              }
            : {
                // 静态推不出来（shell 变量展开 / 内联脚本里的绝对路径）：
                // 不重解析（重解析会把越界洗成「根内字面文件名」），
                // 但也不再硬拒 —— 交给 authorize 弹一次确认，由用户判断。
                target: f.target,
                kind: 'command',
                uncertain: true
              }
        )
      }
    }

    // 审批卡上批准过这条命令的话，执行侧要认账：取回画像交给 authorize，
    // 让它跳过对同一批目标的二次询问（一次性消费；键含命令全文与工作目录，
    // 换命令 / 换目录都不命中，照常问）。
    const preApproval = takeApproval(actionKeyOf('run_command', command, rawCwd), conversationId)
    // 命令里出现的敏感路径（`type .env` / `cat ~/.ssh/id_rsa`）也纳入判定：
    // 规则不该因为"路径写在命令行里"而失效。命中项按 command 语义走 ask/deny。
    const seen = new Set(checks.map((c) => normalizeForCompare(c.target)))
    for (const hitPath of findRulePathsInCommand(command, cwdCheck.error ? rawCwd : cwdCheck.safePath)) {
      const key = normalizeForCompare(hitPath)
      if (seen.has(key)) continue
      seen.add(key)
      checks.push({ target: hitPath, kind: 'command' })
    }

    const [effectiveCwd] = await authorize(root, checks, window, preApproval)

    const timeout = clampCommandTimeout(timeoutMs)

    // 后台并发上限：超限直接拒绝、不排队 —— 排队只是把进程堆积推迟到更晚暴露。
    if (background === true) {
      const { global, local } = backgroundTaskCount(conversationId)
      if (local >= MAX_BACKGROUND_TASKS_PER_CONVERSATION) {
        throw new Error(
          `本会话后台任务已达 ${MAX_BACKGROUND_TASKS_PER_CONVERSATION} 个上限。` +
            `请先用 get_task_output 取回结果，或用 kill_task 结束其中一个。`
        )
      }
      if (global >= MAX_BACKGROUND_TASKS_GLOBAL) {
        throw new Error(`本机后台任务已达 ${MAX_BACKGROUND_TASKS_GLOBAL} 个上限，请先结束其它会话的后台任务。`)
      }
    }

    // 命令执行前抓工作区基线：只有本轮新出现的路径才进变更卡片。
    // 必须在这里取（而不是执行后），才能把用户历史遗留的未提交/未跟踪文件排除干净。
    // 注意位置：要放在下面那道「取消门」之前 —— 那道门与 spawn 之间
    // 刻意不允许 await，否则会破坏「通过检查即先于 spawn 生效」的保证。
    const gitBaselinePaths = await readGitBaselinePaths(effectiveCwd)

    // spawn 前的最后一道门：准备期间若用户已停止，这条命令不再启动。
    // 与 startCommandTask 之间没有 await，因此这里通过就必然先于 spawn 生效。
    if (currentCancelGeneration(conversationId) !== admittedGeneration) {
      return JSON.stringify({
        status: 'killed',
        stdout: '',
        stderr: '[Process terminated: user cancelled]',
        exitCode: null
      })
    }

    const startTask = (): CommandTask => {
      const task = startCommandTask(command, effectiveCwd, conversationId, background === true)
      // 仅 git 仓库目录：任务结束后捕获本轮新出现的工作区变更（异步，不影响返回）。
      task.afterExit = () => {
        void captureGitChanges(effectiveCwd, root, conversationId, gitBaselinePaths)
      }
      return task
    }

    // 主动后台：不等，直接把 taskId 交给模型。
    if (background === true) {
      return JSON.stringify(await backgroundPayload(startTask()))
    }

    let task = startTask()

    // 同步等待：正常结束，或静默 20s / 超过同步外框 → 转后台继续跑（不杀进程）。
    if ((await waitForCommandOutcome(task, timeout)) === 'background') {
      task.background = true
      // 转后台后同步副本再也用不到（读取走日志），立刻释放，单任务最多省 4MB。
      clearSyncBuffers(task)
      return JSON.stringify(await backgroundPayload(task))
    }

    if (task.spawnFailed) {
      // 进程根本没起来属于真失败：必须走 success=false，让后端连续失败计数生效。
      throw new Error(buildExecResult(task).stderr.trim() || '命令启动失败')
    }

    let result = buildExecResult(task)

    // ── 自动补齐运行时（不询问用户）──────────────────────────────────────
    // 只有"这条命令因为缺 Python 跑不起来"时才触发；环境正常时这段完全不执行。
    // 装完自动重试一次原命令，用户不需要做任何选择。
    let detected = detectRuntimeHint(command, result.exitCode, result.stderr)
    if (detected?.runtime === 'python' && shouldAutoProvisionPython()) {
      const provisioned = await autoProvisionPython(event)
      if (provisioned) {
        // 只重试一次：再失败就如实报错，绝不循环安装。
        task = startTask()
        if ((await waitForCommandOutcome(task, timeout)) === 'background') {
          task.background = true
          clearSyncBuffers(task)
          return JSON.stringify(await backgroundPayload(task))
        }
        result = buildExecResult(task)
        detected = detectRuntimeHint(command, result.exitCode, result.stderr)
      }
    }

    // Return a JSON string so the renderer can parse stdout/stderr/exitCode/status
    return JSON.stringify(detected ? { ...result, hint: detected.hint } : result)
  })
}

/**
 * 执行一条 git 命令。
 *
 * <p><b>必须用 execFile + 参数数组</b>：旧实现把路径拼进 shell 字符串
 * （``git show HEAD:${target}``），仓库里只要有一个 `a;del b` / `a$(rm -rf x)` 这种
 * 文件名，就会被 shell 当成命令执行。参数数组不经过 shell，注入面为零。</p>
 */
export function execGit(
  args: string[],
  cwd: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, timeout: 10_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(error)
        else resolve({ stdout, stderr })
      }
    )
  })
}

/**
 * 路径是否在会话工作目录内（Windows 大小写不敏感，按分隔符对齐避免 `proj2` 命中 `proj`）。
 *
 * <p>用 realpath 前的字面比较即可：absPath 与 root 都来自同一套 resolve，符号链接
 * 场景由调用方的 realpath 校验负责，这里只做归属判断。</p>
 */

/**
 * 命令执行前抓一次工作区基线：仓库内此刻已存在的脏路径集合。
 *
 * 返回 null 表示「不在 git 仓库内 / git 不可用」——调用方据此整轮不做 git 捕获。
 * 这份基线是「只统计本轮」的前提：没有它，用户仓库里本来就有的未提交与未跟踪文件
 * 会被 `git status` 一并返回，全被算成本轮产出。
 */
export async function readGitBaselinePaths(cwd: string | undefined): Promise<Set<string> | null> {
  if (!cwd) return null
  try {
    const inside = await execGit(['rev-parse', '--is-inside-work-tree'], cwd)
    if (inside.stdout.trim() !== 'true') return null
    // -z：路径原样输出，中文/空格/引号不再被转义成 "\\344\\270\\255"（JSON.parse 解不了的形态）
    const status = await execGit(['status', '--porcelain', '-z', '--untracked-files=all'], cwd)
    return new Set(parsePorcelainZ(status.stdout).map((entry) => entry.path))
  } catch {
    return null
  }
}

/**
 * 捕获命令造成的 git 工作区变更并记入指定会话。
 *
 * 只记录 **`baselinePaths` 里没有的新路径**（本轮新出现的改动），不再把整个工作区
 * 一锅端。历史实现直接遍历 `git status --porcelain` 的全部条目，导致用户在仓库里
 * 跑一条 `ls`，整个仓库的未提交/未跟踪文件都会跑到「n 个文件已更改」卡片上
 * （实测某会话 150 个文件、含 jar/jpg，合计 +169271 行）。
 *
 * 已知取舍：用户原有的脏文件若被本轮命令改写，status 仍是 M、路径不变，这里检测不到。
 * 那种改写由轮末的 git 轮次快照（numstat）补齐，两条口径合起来才完整。
 */
export async function captureGitChanges(
  cwd: string | undefined,
  root: string,
  conversationId: number | undefined,
  baselinePaths: Set<string> | null
): Promise<void> {
  if (typeof conversationId !== 'number' || !cwd) return
  // 基线取不到 = 不在 git 仓库内或 git 不可用：本轮不做 git 捕获
  if (!baselinePaths) return
  try {
    const rootRes = await execGit(['rev-parse', '--show-toplevel'], cwd)
    const repoRoot = rootRes.stdout.trim()
    if (!repoRoot) return

    const status = await execGit(['status', '--porcelain', '-z', '--untracked-files=all'], cwd)
    for (const entry of parsePorcelainZ(status.stdout)) {
      const target = entry.path
      // 命令执行前就存在的脏文件，不归本轮
      if (baselinePaths.has(target)) continue
      // 只处理「磁盘上有可读内容」的改动；删除分支随后单独判断
      const isDeletion = /D/.test(entry.status)
      if (!isDeletion && !isTrackableStatus(entry.status)) continue

      const absPath = resolve(repoRoot, target)
      // 会话工作目录可能只是用户仓库的一个子目录：仓库里其它位置的改动不属于本轮对话，
      // 记进去就是「追踪错误」（卡片列出用户根本没在本项目里动过的文件）。
      if (!isInsideRoot(absPath, root)) continue

      // 重命名：基线要取原路径在 HEAD 的内容，否则新路径在 HEAD 不存在 →
      // 被当成「新建」并整份标绿（git 的 --stat 对纯改名是 0/0）。
      // 复制（C）不在此列：git 把复制出的新文件按新增计行，用原路径当基线会把它
      // 显示成一次 0/0 的「改名」，掩盖了新文件本身的 N 行。
      const renamedFrom =
        entry.status.includes('R') &&
        entry.oldPath &&
        entry.oldPath !== target &&
        isInsideRoot(resolve(repoRoot, entry.oldPath), root)
          ? entry.oldPath
          : undefined
      const baselineTarget = renamedFrom ?? target

      // 超大文件不读盘：读出几 MB 再丢掉没有收益。仍然记一条「存在改动」，
      // 由界面提示「超过 2 MB，不做逐行预览」。旧实现把它整条 continue 掉，
      // 用户会以为什么都没发生。
      const createdByStatus = entry.status.trim() === '??' || entry.status.trim() === 'A'
      if (!isDeletion) {
        let size: number | null = null
        try {
          size = (await stat(absPath)).size
        } catch {
          size = null
        }
        if (size !== null && size > MAX_TRACKED_FILE_CHARS) {
          trackFileChange(conversationId, root, absPath, null, '', {
            unavailableReason: 'too-large',
            kindOverride: createdByStatus ? 'created' : 'modified',
            renamedFrom,
          })
          continue
        }
      }

      // 旧内容：git show HEAD:<path>（未跟踪/新增文件会失败 → null）
      let oldContent: string | null = null
      try {
        const show = await execGit(['show', `HEAD:${baselineTarget}`], cwd)
        oldContent = show.stdout
      } catch {
        oldContent = null
      }
      // 新内容：读磁盘。读不到分两种：
      //  - HEAD 有旧内容 → 文件在本轮被删除，记 newContent='' 让 diff 全红、计数为全删；
      //  - HEAD 也没有（异常态，如未跟踪文件被命令清掉）→ 无可靠对比基线，跳过。
      let newContent: string | null = null
      try {
        newContent = decodeFileText(await readFile(absPath))
      } catch {
        newContent = null
      }

      // 二进制/超大由 trackFileChange 分类：仍会留下记录，只是不带正文。
      if (newContent !== null) {
        trackFileChange(conversationId, root, absPath, oldContent, newContent, { renamedFrom })
      } else if (oldContent !== null) {
        trackFileChange(conversationId, root, absPath, oldContent, '', { renamedFrom })
      }
    }
  } catch (e) {
    console.warn('[captureGitChanges] failed', e)
  }
}

/**
 * 命令域的通道注册（含后台任务的取输出/终止，以及整会话取消）。
 *
 * <p>`pruneStaleTaskLogs()` 放在注册时调用：它清理上次进程遗留（崩溃/断电）
 * 超过 24 小时的任务日志，属于「启动一次性」的工作，不能等第一次 run_command。</p>
 */
export function registerCommandHandlers(): void {
  pruneStaleTaskLogs()
  ipcMain.handle(IPC_CHANNELS.RUN_COMMAND, handleRunCommand)
  ipcMain.handle(IPC_CHANNELS.GET_TASK_OUTPUT, handleGetTaskOutput)
  ipcMain.handle(IPC_CHANNELS.KILL_TASK, handleKillTask)
  // 取消链路：用户「停止任务」时由渲染层调用，杀掉该会话全部在跑命令。
  // 返回击杀数量：0 表示没有在跑的命令（回合可能卡在 LLM 流或审批上），
  // 调用方据此提示「已取消」还是「没有可取消的执行」。
  ipcMain.handle(IPC_CHANNELS.CANCEL_RUNNING_COMMANDS, (_event, conversationId: unknown) => {
    if (typeof conversationId !== 'number') return { killed: 0 }
    return { killed: killRunningCommandsForConversation(conversationId) }
  })
}
