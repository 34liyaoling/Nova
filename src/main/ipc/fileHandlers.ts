import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  stat,
  realpath,
  open
} from 'fs/promises'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type WriteStream
} from 'fs'
import { dialog, ipcMain, BrowserWindow, app, shell } from 'electron'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path'
import { homedir, tmpdir } from 'os'
import { randomUUID } from 'crypto'
import {
  recordTurnSnapshot,
  registerFileTurnSnapshotHandlers,
  setTurnCommitListener,
  setTurnRootResolver,
  type TurnCommitEvent,
} from './fileTurnSnapshots'
import {
  classifyFileContent,
  fitsContentBudget,
  isTrackableStatus,
  parsePorcelainZ,
  resolveDeletedRecord,
  type ContentUnavailableReason,
} from './fileChangeUtils'
import { countDiffLines } from '../../shared/lineDiff'
import { languageForPath } from '../../shared/codeLanguage'
import { buildCommandEnv } from '../runtimes/env'
import { detectRuntimeHint } from '../runtimes/commandHint'
import { installPython } from '../runtimes/install'
import { invalidateRuntimesRoot, ensureRuntimesRoot, runtimesRoot, defaultRuntimesRoot } from '../runtimes/layout'
import { loadRuntimePrefs, updateRuntimePrefs } from '../runtimes/prefs'
import { getEnvBlock, invalidateEnvBlock } from '../runtimes/envBlock'
import { invalidateProbe, probeAll } from '../runtimes/probe'
import {
  exec,
  execFile,
  spawn,
  type ChildProcess
} from 'child_process'
import { RULE_IMMUNE_TOOLS, isSafeCommandVerb } from '../../shared/types'
import type {
  ToolExecutionResult,
  ToolResultImage,
  FileChangeSummary,
  AttachmentFile,
  SelectFilesResult,
  ActionProfile,
  ActionTarget,
  DescribeActionResult,
  DescribeActionRequest
} from '../../shared/types'
import { COMMAND_DENIED_PREFIX } from '../../shared/types'
import {
  getFileAccess,
  getApprovalPolicy,
  getLegacyPermission,
  setLegacyPermission,
  setMode,
  getConfirmTimeoutSec,
  setConfirmTimeoutSec as setPolicyConfirmTimeout,
  getStatus as getPolicyStatus,
  loadSandboxPolicy,
  addGrant,
  hasGrant,
  listGrants,
  revokeGrant,
  revokeAllGrants,
  upsertRule,
  removeRule,
  clearRules,
  listRules,
  MAX_RULE_TOOL_LEN,
  splitLegacyPermission,
  // v5 决策库：静态不可校验目标的会话记忆也并进来了，不再有单独的 uncertainMemory。
  addTargetDecision,
  targetDecisionOf,
  clearSessionDecisions,
  listDecisions,
  removeDecision,
  setMcpServerTrusted,
  type ApprovalPolicy,
  type ApprovalRule,
  type FileAccess,
  type SandboxOpKind,
  type SandboxPermission
} from '../sandbox/policy'
import {
  askConfirm,
  newConfirmId,
  registerSandboxConfirmIpc,
  type ConfirmOutcome
} from '../sandbox/confirm'
import { actionKeyOf, commandVerbOf, isIrreversibleCommand } from '../sandbox/actionProfile'
import { matchFileRule, type FileOp } from '../sandbox/fileRules'
import {
  issueActionProfile,
  issuedProfileOf,
  registerApproval,
  takeApproval
} from '../sandbox/approvalRegistry'

/**
 * 命令同步等待的出厂时长（120 秒）。
 *
 * <p>语义已变：**到点不再杀进程**，而是把等待转成后台任务继续跑。20 秒无新输出会
 * 更早地触发同一个转换（见 {@link SYNC_SILENCE_BACKGROUND_MS}）。</p>
 *
 * <p>与后端的关系：`run_command` 在后端走长窗口（默认 620s），所以 120 秒的同步
 * 上限不会撞上后端 30 秒的默认窗口。改这个值时务必同步确认后端
 * `agent.tool-wait.long-tool-seconds` 仍大于它 + 余量。</p>
 */
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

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

/** `get_task_output` 的等待参数边界：默认 60 秒，最长 600 秒。 */
const DEFAULT_TASK_WAIT_MS = 60_000
const MIN_TASK_WAIT_MS = 1_000
const MAX_TASK_WAIT_MS = 600_000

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
 * `sandbox:get-status`，运维改配置后界面就是假数字 —— 凡是展示服务端配置都必须真去拿。
 */

/** 命令超时的下限/上限（渲染层传入的 timeoutMs 会被钳制到这个区间）。 */
const MIN_COMMAND_TIMEOUT_MS = 1_000
const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000

/**
 * 取渲染层传入的超时并钳制到 [MIN_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS]。
 *
 * 未传或非有限数值时回退 DEFAULT_COMMAND_TIMEOUT_MS；显式传入的有限值按原样
 * 保留（仍受上下限钳制）。抽成纯函数以便单测直接验证这段边界语义。
 */
export function clampCommandTimeout(timeoutMs?: number): number {
  const raw =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
      ? timeoutMs
      : DEFAULT_COMMAND_TIMEOUT_MS
  return Math.min(Math.max(raw, MIN_COMMAND_TIMEOUT_MS), MAX_COMMAND_TIMEOUT_MS)
}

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
 * 交付给上层的**单路**输出字符上限（stdout / stderr 各算各的）。
 *
 * <p>超过就截断：保留头 + 尾（错误信息通常压在尾部），中间标注省略了多少字符，并附
 * `taskId` 让模型用 `get_task_output(cursor=0)` 续读完整日志。</p>
 *
 * <p>为什么是 5 万而不是更大：工具结果会**永久留在对话历史里**，模型之后每一轮都要
 * 重新读它。实测 26 万字符（旧的 256K 上限）会把单轮 prompt 顶到 11 万 token、
 * 缓存命中率从 0.99 掉到 0.23、单轮成本从 ¥0.015 涨到 ¥0.197，还会把同一会话里
 * 其它工具挤到超时。后端本身就把单条工具结果裁到 50,000 字符（`maxChars=50000`），
 * 客户端再传更多只是白跑一趟。</p>
 */
const MAX_OUTPUT_CHARS = 50_000

/** 单个附件读取的字节上限（超出按前缀截断），避免把大文件灌进上下文。 */
const MAX_ATTACHMENT_BYTES = 256 * 1024

/** 一次最多附加的文件数量。 */
const MAX_ATTACHMENT_FILES = 10

/**
 * 主进程硬校验：拒绝明显破坏性的系统命令，防止被渲染页或提示注入诱导执行。
 * 只拦截整条命令里的高危系统操作，不误伤 `rm`、`git`、`npm run format` 等常规开发命令。
 * 命中任一规则即抛错，命令不会被执行。作为 authorize（限 cwd）之外的兜底。
 */
function assertCommandSafe(command: string): void {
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

/**
 * Wrap a handler in a try/catch so it never throws to the IPC caller.
 * Always returns a ToolExecutionResult, measuring the elapsed time.
 */
/** 工具实现可以只返回文本，也可以额外带回图片（read_file 读图片时）。 */
type SafeExecOutput = string | { data: string; images?: ToolResultImage[] }

async function safeExecute(
  fn: () => Promise<SafeExecOutput>
): Promise<ToolExecutionResult> {
  const start = Date.now()
  try {
    const result = await fn()
    const durationMs = Date.now() - start
    return typeof result === 'string'
      ? { success: true, data: result, durationMs }
      : { success: true, data: result.data, images: result.images, durationMs }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return { success: false, error: message, durationMs: Date.now() - start }
  }
}

/**
 * Validate that a value is a non-empty string.
 * Returns an error message string if invalid, or null if valid.
 */
function validateNonEmptyString(
  value: unknown,
  label: string
): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    return `${label} must be a non-empty string`
  }
  return null
}

// ---------------------------------------------------------------------------
// IPC channel names (kept in sync with src/preload/index.ts)
// ---------------------------------------------------------------------------

export const IPC_CHANNELS = {
  READ_FILE: 'tool:read-file',
  WRITE_FILE: 'tool:write-file',
  EDIT_FILE: 'tool:edit-file',
  RUN_COMMAND: 'tool:run-command',
  LIST_DIRECTORY: 'tool:list-directory',
  SELECT_FOLDER: 'dialog:select-folder',
  SELECT_FILES: 'dialog:select-files',
  SET_PROJECT: 'sandbox:set-project',
  SET_PERMISSION: 'sandbox:set-permission',
  /** 查询主进程当前沙箱档位（权威值，启动对齐用）。 */
  GET_PERMISSION: 'sandbox:get-permission',
  /** 读取沙箱设置（确认框等待时长等）。 */
  GET_SANDBOX_SETTINGS: 'sandbox:get-settings',
  /** 更新沙箱设置并落盘。 */
  SET_SANDBOX_SETTINGS: 'sandbox:set-settings',
  /** 权限中心聚合查询：档位 + 两个超时 + 已授权清单（一次拉全，设置页用）。 */
  GET_SANDBOX_STATUS: 'sandbox:get-status',
  /** 设置两维模型（文件访问 / 审批强度）。 */
  SET_SANDBOX_MODE: 'sandbox:set-mode',
  /** 撤销某条越界授权（按 root + 可选的操作类型）。 */
  REVOKE_GRANT: 'sandbox:revoke-grant',
  /** 撤销全部越界授权。 */
  REVOKE_ALL_GRANTS: 'sandbox:revoke-all-grants',
  /** 新增/覆盖一条自动批准规则。 */
  UPSERT_RULE: 'sandbox:upsert-rule',
  /** 删除一条自动批准规则。 */
  REMOVE_RULE: 'sandbox:remove-rule',
  /** 清空全部自动批准规则。 */
  CLEAR_RULES: 'sandbox:clear-rules',
  SET_SESSION_WORKSPACE: 'sandbox:set-session-workspace',
  /** 读取「自动创建」目录根（未手选文件夹的会话共用）。 */
  GET_AUTO_WORKSPACE: 'sandbox:get-auto-workspace',
  /**
   * 计算一次「动作」的风险画像（命令首词 / 目标路径 / 不可逆性）。
   *
   * <p>审批卡在**渲染前**调用：卡面要写的是结论（"会删掉 D 盘这两个目录"），
   * 不是让用户自己去读命令行原文。这是「一次动作 = 一次决策」的第一步。</p>
   */
  DESCRIBE_ACTION: 'sandbox:describe-action',
  /**
   * 用户在审批卡上点了「允许」：登记该动作已批准（一次性，按画像键绑定）。
   * 执行侧 `authorize` 据此跳过对同一批目标的二次询问。
   */
  REGISTER_ACTION_APPROVAL: 'sandbox:register-approval',
  /**
   * 「我的授权」面板：一次拉全所有生效决策（目录授权 / 规则 / 会话级确认）。
   *
   * <p>替代原来两个割裂的 IPC（grants 与 rules 各拉一份）—— 用户要回答的是
   * 「下次还问不问」，那就得在一张表里看到全部，而不是在两个抽屉之间对照。</p>
   */
  LIST_DECISIONS: 'sandbox:list-decisions',
  /** 按 id 撤销一条决策：目录 / 规则 / 会话级目标统一入口。 */
  REMOVE_DECISION: 'sandbox:remove-decision',
  /**
   * 把某张卡上列出的越界目录**持久化**为授权。
   *
   * <p>用户点「不再审核 X」时的语义是"以后别再问我这件事"—— 那就不能只写一条命令规则、
   * 却让路径维度继续逐次询问。授予范围严格取自主进程下发的画像，不接受任意路径。</p>
   */
  GRANT_ACTION_TARGETS: 'sandbox:grant-action-targets',
  /**
   * 设置某台 MCP server 的信任级别。
   *
   * <p>这是一条**放宽**通道：信任之后，该服务自报的「只读」注解会被采信，只读工具
   * 不再逐次询问。所以开启方向必须过原生确认（渲染层的点击可被伪造）。</p>
   */
  SET_MCP_TRUST: 'sandbox:set-mcp-trust',
  GET_FILE_CHANGES: 'tracking:get-file-changes',
  /** 按轮返回变更元数据（渲染层据此把卡片挂到对应消息下面）。 */
  GET_FILE_CHANGES_BY_TURN: 'tracking:get-file-changes-by-turn',
  /** 单轮完整明细（带正文），点开某轮卡片时取。 */
  GET_FILE_TURN_DETAIL: 'tracking:get-turn-detail',
  /** 开始新一轮：把后续写入绑定到该轮的用户消息 id。 */
  BEGIN_FILE_TURN: 'tracking:begin-turn',
  /** 解绑当前轮（不清历史）。 */
  RESET_FILE_CHANGES: 'tracking:reset-file-changes',
  /** 回退后剪掉该轮及之后的追踪记录。 */
  PRUNE_FILE_CHANGES: 'tracking:prune',
  /** 轮末收尾：按磁盘对账当前轮（「建了又删」的临时文件不留痕迹）。 */
  FINALIZE_FILE_TURN: 'tracking:finalize-turn',
  /** 删除会话时连带清掉该会话的追踪文件。 */
  DROP_FILE_TRACKING: 'tracking:drop',
  /** 在会话工作目录里按文件名搜索（右栏搜索框用；只列路径，不读内容）。 */
  SEARCH_FILES: 'files:search',
  /** 取消某会话全部在跑的 run_command（kill 进程树），返回击杀数量。 */
  CANCEL_RUNNING_COMMANDS: 'tool:cancel-running-commands',
  /** 增量读取后台任务输出（waitMs 到期返回快照，不算失败）。 */
  GET_TASK_OUTPUT: 'tool:get-task-output',
  /** 主动终止后台任务（进程树）。 */
  KILL_TASK: 'tool:kill-task',
  /**
   * 探测本机运行时并返回环境事实块。
   *
   * <p>渲染层在启动时拉一次并缓存，发消息时随 SendMessageRequest.clientEnv 上行。
   * 只读、无副作用，因此不需要授权。</p>
   */
  RUNTIME_PROBE: 'runtime:probe',
  /** 发起 Python 运行时安装（下载 + 冒烟 + 原子落指针）。 */
  RUNTIME_INSTALL: 'runtime:install',
  /** 取消进行中的安装。 */
  RUNTIME_CANCEL_INSTALL: 'runtime:cancel-install',
  /** 安装进度（主进程 → 渲染层单向推送）。 */
  RUNTIME_INSTALL_PROGRESS: 'runtime:install-progress',
  /** 在文件管理器中打开运行时目录。 */
  RUNTIME_OPEN_DIR: 'runtime:open-dir',
  /** 读取运行时偏好（自定义路径 / 存储位置）。 */
  RUNTIME_GET_PREFS: 'runtime:get-prefs',
  /** 更新运行时偏好。 */
  RUNTIME_SET_PREFS: 'runtime:set-prefs',
  /** 弹系统选择框挑可执行文件/目录。 */
  RUNTIME_PICK_PATH: 'runtime:pick-path'
} as const

// ---------------------------------------------------------------------------
// Sandbox state + path scope checks
// ---------------------------------------------------------------------------

/**
 * Permission levels for the AI sandbox.
 * - readonly:  only read files inside the project root; writes / commands blocked
 * - standard:  read/write inside the project root; escaping ops ask for confirmation
 *              once per session (remembered after approval)
 * - full:      same escape handling as standard; the difference is intent — the user
 *              explicitly opted into "full access", and dialogs say so
 *
 * 状态的**唯一归属**已迁到 `sandbox/policy.ts`（含持久化与授权清单）；
 * 本文件只做判定与交互，类型从那里 import 后复用，避免出现两份字面量联合。
 */

/// Which operations touch the filesystem outside a pure read.
type OpKind = 'read' | 'write' | 'command'

/** 交给 `authorize` 的一次路径范围检查（单文件操作 1 条；命令可多条）。 */
export interface ScopeCheck {
  target: string
  kind: OpKind
  /** 越界被拒时的错误文案（缺省用 checkPathInScope 的 error）。 */
  denyMessage?: string
/**
 * 扫描层判定「落点静态不可知」（shell 变量展开、内联脚本里的路径）。
 *
 * 置真时 {@link authorize} **跳过路径解析**（重判会把 `%USERPROFILE%\x` 经
 * resolve(root,…) 解析成根内的**字面文件名**，把越界洗成范围内），
 * 但**不直接拒绝** —— 交给用户确认一次。
 *
 * 「我推不出来」不等于「我确定它违规」。此前把两者混为一谈，正是
 * `foreach($f in …)`、`$c=Get-Content …` 这类正常命令被硬拒的根源。
 */
  uncertain?: boolean
}

/**
 * 「静态不可确定」检点的内部标记。
 *
 * 不再作为错误文案抛给用户：这类目标现在走「确认一次」的流程（见 confirmUncertain），
 * 而不是直接拒绝。保留一个稳定的字符串只是为了让 violations 收集逻辑能识别它。
 */
const UNCERTAIN_TARGET_ERROR = 'UNCERTAIN_TARGET'

/**
 * 用户手选的项目根（选择文件夹 / set-project 设置）。为空时按会话分配默认目录。
 * 这两个状态刻意分开：以前共用一个 projectRoot，导致「自动分配的会话目录」被当成
 * 「用户已选目录」，第二个会话直接复用了第一个会话的工作目录。
 */
let userSelectedRoot: string | null = null
let projectSelectionGeneration = 0
/** conversationId → 已绑定的执行根，包含手选目录和自动目录。 */
const sessionRoots = new Map<number, string>()

/**
 * 命令扫描层「静态不确定目标」的会话记忆 —— **已并入决策库**。
 *
 * <p>这类目标（`%USERPROFILE%\x`、内联脚本里的绝对路径）不是「确知越界」，而是
 * 「推不出来」——授权不该被放大成整棵树，所以它们**不写成 path 决策**，只按 token
 * 记一条 `kind:'target'`、`scope:'session'` 的决策（见 policy.addTargetDecision）。</p>
 *
 * <p>v5 之前这里是一个独立的 Set 对，与 grants / rules 各记一套 —— 于是同一次
 * 「我同意过了」在三个维度上分别失效。现在只剩一份记忆，切档位 / 换根一律走
 * {@link clearSessionDecisions} 统一复位。</p>
 */

// 沙箱可配置项（确认框等待时长）与档位持久化已并入 `sandbox/policy.ts`：
// 档位、超时、授权清单本来就是同一份用户决策，分三个文件落盘意味着可以出现
// 「档位已切、授权没清」的半更新状态，启动还要读三次。

// ── 文件改动追踪（任务结束显示"n 个文件已更改"+diff） ───────────────────────
// conversationId → (绝对路径 → {修改前, 修改后, 记录时的沙箱根})。只追踪显式写入
// （write/edit）与 git 目录下的命令（run_command 执行后 git status/diff 捕获）。
interface FileChangeRecord {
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
interface ConversationTracking {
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

function emptyTracking(): ConversationTracking {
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
function trackingForRead(conversationId: number): ConversationTracking | null {
  const cached = conversationTracking.get(conversationId)
  if (cached) return cached
  const persisted = loadTrackingFile(conversationId)
  if (persisted) conversationTracking.set(conversationId, persisted)
  return persisted
}

/** 写路径：内存 → 磁盘 → 新建。写操作绝不能丢掉磁盘上已有的历史轮。 */
function trackingForWrite(conversationId: number): ConversationTracking {
  const loaded = trackingForRead(conversationId)
  if (loaded) return loaded
  const created = emptyTracking()
  conversationTracking.set(conversationId, created)
  return created
}

/** 取（必要时创建）某轮的记录表。 */
function recordsOf(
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
function activeRecords(tracking: ConversationTracking): Map<string, FileChangeRecord> {
  return tracking.currentMessageId === null
    ? tracking.pending
    : recordsOf(tracking, tracking.currentMessageId)
}

/** 一组记录的（old + new）字符总量。 */
function contentChars(records: Map<string, FileChangeRecord>): number {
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
const MAX_TRACKED_FILE_CHARS = 2 * 1024 * 1024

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
function convContentChars(tracking: ConversationTracking): number {
  let total = contentChars(tracking.pending)
  for (const recs of Array.from(tracking.turns.values())) total += contentChars(recs)
  for (const recs of Array.from(tracking.legacyTurns.values())) total += contentChars(recs)
  return total
}

/** 会话累计的记录条数。 */
function convRecordCount(tracking: ConversationTracking): number {
  let total = tracking.pending.size
  for (const recs of Array.from(tracking.turns.values())) total += recs.size
  for (const recs of Array.from(tracking.legacyTurns.values())) total += recs.size
  return total
}

/** 单次工具风暴内合并写入的防抖窗口（同文件连续 edit 只落最后一版）。 */
const TRACKING_FLUSH_DELAY_MS = 250
const trackingFlushTimers = new Map<number, NodeJS.Timeout>()

function trackingDir(): string {
  return join(app.getPath('userData'), 'file-change-tracking')
}

function trackingPathFor(conversationId: number): string {
  return join(trackingDir(), `${conversationId}.json`)
}

/** 同步原子写：同卷 tmp + rename，避免崩溃/断电留下写一半的 JSON。 */
function writeTrackingFile(conversationId: number): void {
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

function deleteTrackingFile(conversationId: number): void {
  try {
    rmSync(trackingPathFor(conversationId), { force: true })
  } catch (e) {
    console.warn('[tracking] 删除持久化文件失败:', e)
  }
}

/** 安排一次防抖落盘；250ms 内的连续写入合并成一次磁盘 IO。 */
function scheduleTrackingFlush(conversationId: number): void {
  const existing = trackingFlushTimers.get(conversationId)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    trackingFlushTimers.delete(conversationId)
    writeTrackingFile(conversationId)
  }, TRACKING_FLUSH_DELAY_MS)
  trackingFlushTimers.set(conversationId, timer)
}

/** 严格校验一条落盘记录；任何字段形状不对都丢弃该条而不是整份作废。 */
function isFileChangeRecord(value: unknown): value is FileChangeRecord {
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
function parseRecordEntries(raw: unknown): Map<string, FileChangeRecord> {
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
function loadTrackingFile(conversationId: number): ConversationTracking | null {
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
function trackFileChange(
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

/** 默认工作目录根（Nova 安装后即存在）：<userData>/work-mode-projects。 */
function defaultWorkspaceRoot(): string {
  return join(app.getPath('userData'), 'work-mode-projects')
}

/**
 * 解析某次工具调用应使用的沙箱根。
 * 优先会话已绑定的根；首次绑定采用用户手选根或该会话的默认目录。每次 mkdir 递归，
 * 顺带保证目录被外部删除后能自愈。无法确定会话时抛错（不再退回全局根）。
 */
async function resolveRootForConversation(
  conversationId: number | null | undefined
): Promise<string> {
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) {
    throw new Error('尚未选择项目文件夹，且无法确定所属会话，禁止该操作。请先打开一个文件夹。')
  }
  const dir =
    sessionRoots.get(conversationId) ?? userSelectedRoot ?? join(defaultWorkspaceRoot(), String(conversationId))
  sessionRoots.set(conversationId, dir)
  await mkdir(dir, { recursive: true })
  return dir
}

/** Normalize a project root for comparison (resolve + lowercase on win32). */
function normalizeForCompare(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Resolve a tool-supplied path against the sandbox root so that relative
 * paths are rooted at the project (matching how authorize validates).
 * This fixes the "validates against projectRoot but reads from process cwd"
 * mismatch: both the scope check and the actual FS read now use the same path.
 * Returns the original absolute path unchanged; relative paths get resolved
 * under the root.
 */
function resolveInProject(root: string, target: string): string {
  if (!target) return target
  if (isAbsolute(target)) return target
  return resolve(root, target)
}

/** 无害的空设备：这类根外路径不应被判为逃逸。 */
function isSafeSink(p: string): boolean {
  const n = p.replace(/\\/g, '/').toLowerCase()
  return n === '/dev/null' || n === '/dev/stdout' || n === '/dev/stderr' || n === 'nul'
}

/**
 * 解析目标最近「已存在祖先」的真实路径，再把不存在的词法尾巴拼回去。
 * 用于新建文件：既挡住「符号链接父目录指向根外」的逃逸，又不会把目标塌缩成
 * 祖先本身（后者会让 relative 变成 ''，被写入分支误判成"写入根目录本身"）。
 */
async function resolveNearestAncestor(abs: string): Promise<string> {
  let probe = abs
  while (true) {
    try {
      const resolvedAncestor = await realpath(probe)
      const tail = relative(probe, abs)
      return tail ? resolve(resolvedAncestor, tail) : resolvedAncestor
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return abs // 盘符根也不存在：保留词法路径
      probe = parent
    }
  }
}

interface ScopeResult {
  /** 越界时是错误信息，合法时为 null。 */
  error: string | null
  /** 已完成符号链接解析的安全路径，实际读写应以它为准。 */
  safePath: string
}

/**
 * Check whether `target` stays inside `root`. Resolves `..` / symlinks and
 * lowercases drive letters on Windows so `D:\Foo` vs `d:\foo` don't bypass it.
 * Also resolves the root itself, so a symlinked / short-named root doesn't
 * misjudge legitimate files as out of scope.
 */
async function checkPathInScope(
  root: string,
  target: string,
  kind: OpKind
): Promise<ScopeResult> {
  // Reject goofy input outright.
  if (baseIsUnsafe(root)) {
    return { error: `沙箱根目录不可用：${root}`, safePath: target }
  }

  // 根也解析为真实路径：两侧算法一致，避免符号链接/短名导致根内文件被误判越界。
  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch {
    return { error: `沙箱根目录不存在或不可访问：${root}`, safePath: target }
  }
  const rootNorm = normalizeForCompare(rootReal)

  // Resolve against the project root so relative paths (e.g. "src/main.ts")
  // are treated as being under the root, and absolute paths are checked as-is.
  const abs = isAbsolute(target) ? target : resolve(rootReal, target)
  let real = abs
  try {
    real = await realpath(abs)
  } catch {
    // 目标还不存在（新建文件）：回溯最近已存在祖先再拼词法尾巴。
    real = await resolveNearestAncestor(abs)
  }

  const absNorm = normalizeForCompare(real)
  const rel = relative(rootNorm, absNorm)

  // If the resolved path is outside the root, `relative` yields `..` or an
  // absolute path.
  const isInside =
    rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))

  if (kind === 'command') {
    // Commands may target a directory at/under the root (their cwd).
    return isInside
      ? { error: null, safePath: real }
      : { error: `命令工作目录超出沙箱范围：${real}`, safePath: real }
  }
  if (kind === 'read') {
    // Allow reading the root dir itself.
    return isInside
      ? { error: null, safePath: real }
      : { error: `文件超出沙箱范围（只读作用于项目根目录内）：${real}`, safePath: real }
  }
  // write: must not be the root itself and must be strictly inside.
  if (rel === '' || rel === '.') {
    return { error: `不能写入项目根目录本身：${real}`, safePath: real }
  }
  return isInside
    ? { error: null, safePath: real }
    : { error: `文件超出沙箱范围，禁止写入：${real}`, safePath: real }
}

/** Guard: reject empty / non-absolute / root-or-drive-root roots like `D:\`. */
function baseIsUnsafe(root: string): boolean {
  if (!root || !isAbsolute(root)) return true
  const rootNorm = normalizeForCompare(root)
  // Windows drive root "D:\" or "D:/" -> treat as too broad.
  if (process.platform === 'win32' && /^[a-z]:[\\/]?$/i.test(root.trim())) {
    return true
  }
  if (rootNorm === sep) return true // "/" on unix
  // Minimal depth guard (mirrors CodePilot's getPathDepth >= 2).
  return root.split(/[\\/]/).filter(Boolean).length < 2
}

/**
 * 校验用户手选的沙箱根：必须存在、是目录、非盘符根/根目录、深度足够，
 * 并返回解析后的真实路径。设置时就挡掉，避免之后每次工具调用都失败。
 */
async function validateUserRoot(
  input: string
): Promise<{ root: string } | { error: string }> {
  const trimmed = input.trim()
  if (baseIsUnsafe(trimmed)) {
    return { error: '所选路径过于宽泛（不能使用盘符根或系统根目录作为项目文件夹）' }
  }
  let st
  try {
    st = await stat(trimmed)
  } catch {
    return { error: '目录不存在，无法设为项目文件夹' }
  }
  if (!st.isDirectory()) {
    return { error: '所选路径不是目录，无法设为项目文件夹' }
  }
  try {
    return { root: await realpath(trimmed) }
  } catch {
    return { error: '目录不可访问，无法设为项目文件夹' }
  }
}

/**
 * 一次授权能覆盖的最浅层级：至少两级（`C:////dir`）。
 *
 * <p>比这更浅就是盘符根，一旦被记成授权等于**整盘放行**。实测数据里真的出现过一条
 * `root: "\\"`（命令授权）—— 用户点了一次"允许"，换来的却是全盘免问。
 * 加了这条护栏后，宁可只授权这一个文件，也不退到盘。</p>
 */
function isTooShallowToGrant(scope: string): boolean {
  const normalized = resolve(scope).replace(/[\\/]+$/, '')
  if (!normalized) return true
  return /^[A-Za-z]:$/.test(normalized)
}

/**
 * 一次越界放行的**作用域**：文件记它所在的目录，目录记它自己。
 *
 * <p>为什么不记工作目录（改造前的做法）：那等于「允许过一次越界命令，之后这个
 * 工作目录下任何越界命令都不再问」—— 用户为了读一眼日志点的允许，把全盘的写和
 * 命令一起放开了。本文件另一处的原则是"授权不该被放大成整棵树"，那条原则同样
 * 适用于这里。</p>
 *
 * <p>为什么不记具体文件：目录里的日志/构建产物天天换名字，逐文件记只会让用户
 * 反复点允许。目录是"用户心里的一个地方"，也是最接近浏览器「允许此站点」的粒度。</p>
 */
async function grantScopeOf(target: string): Promise<string> {
  let scope = dirname(resolve(target))
  try {
    const st = await stat(target)
    // 越界的是目录本身（如 list_directory）：授权这个目录，而不是它的父目录 ——
    // 否则「允许看 D://logs」会变成「允许看 D://」，那是另一回事。
    if (st.isDirectory()) scope = resolve(target)
  } catch {
    // 目标还不存在（写一个新文件）：退到父目录。
  }
  // 退到盘符根就**不退**：宁可只授权这一个文件，也不能把整个盘放开。
  if (isTooShallowToGrant(scope)) return resolve(target)
  return scope
}

/**
 * 唯一的授权决策入口：所有文件 / 命令操作都必须经此判定。
 * 传入一组待检路径（单文件操作 1 条；run_command 为 cwd + 命令串里的越界路径），
 * 返回与输入同序、已完成符号链接解析的安全路径，调用方以它为准做实际读写。
 * 越界时按档位处理：
 *  - readonly：范围内读放行；读之外的任何操作、或越界读，一律抛错。
 *  - standard（含 `danger-only`）：范围内读写/命令照常；越界（含命令串里的越界路径）
 *              **弹一次确认**，同意后按「目标所在目录 + 操作类型」记住（见 grantScopeOf），
 *              拒绝则抛错。
 *  - 完全访问（`approvalPolicy = 'never'`）：**本地不再弹任何确认框** —— 越界与
 *              「命令看不懂」一律放行。这不是遗漏而是档位语义：用户要的就是不再被问
 *              （详见下方 ② 分支的说明）。deny 规则与只读档仍然生效。
 */
/** 搜索遍历的硬上限：条目数 / 结果数 / 目录深度。 */
const SEARCH_MAX_ENTRIES = 20000
const SEARCH_MAX_RESULTS = 300
const SEARCH_MAX_DEPTH = 8
/** 搜索时跳过的目录（依赖、产物、版本库、缓存）。 */
const SEARCH_IGNORE_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'vendor',
  '__pycache__', 'venv', 'tmp', 'temp', 'logs'
])

export async function authorize(
  root: string,
  checks: ScopeCheck[],
  window: BrowserWindow | null,
  preApproval?: ActionProfile | null
): Promise<string[]> {
  // 文件访问是**本地**的边界：只读时读写命令一律拒。与后端审批强度无关。
  const fileAccess = getFileAccess()

  if (fileAccess === 'readonly' && checks.some((c) => c.kind !== 'read')) {
    throw new Error(
      '当前为「只读」权限，AI 不能修改文件或执行命令。请在「设置 → 权限」或输入框底部切换。'
    )
  }

  const results = await Promise.all(
    checks.map((c) =>
      // 扫描层已定结论的检点不再进入路径解析：解析会把「静态不可知」洗成
      // 「范围内字面文件名」，等于用重判覆盖扫描结论（见 ScopeCheck.uncertain）。
      c.uncertain
        ? Promise.resolve<ScopeResult>({
            error: UNCERTAIN_TARGET_ERROR,
            safePath: c.target
          })
        : checkPathInScope(root, c.target, c.kind)
    )
  )

  /**
   * 路径规则表优先于范围判定。
   *
   * <p>规则表达的是**例外**：`~/.ssh` 连读都要问、`.env` 不许静默读、`~/.aws` 读可以改不行。
   * 它和"在不在工作目录内"是两个正交的问题 —— 项目里的 `.env` 也在工作目录内，
   * 但它照样是密钥。所以规则先判，判不出结论（null）才落到范围逻辑。</p>
   */
  const opOf = (kind: OpKind): FileOp => (kind === 'read' ? 'read' : 'write')
  const ruleOf = (c: ScopeCheck): ReturnType<typeof matchFileRule> =>
    matchFileRule(c.target, opOf(c.kind))

  // ① deny：直接拒，不给"问一次"的机会 —— 被拒绝的位置本来就不该有替代路径。
  const deniedCheck = checks.find((c) => ruleOf(c)?.verdict === 'deny')
  if (deniedCheck) {
    const hit = ruleOf(deniedCheck)
    throw new Error(
      `该路径被安全规则拒绝（${hit?.rule.note ?? '敏感位置'}）：${deniedCheck.target}`
    )
  }

  /**
   * ② 完全访问（`approvalPolicy = 'never'`）：本地不再产生任何确认。
   *
   * <p><b>「全部免确认」按字面实现</b>。旧实现把它解释成"只免后端逐次审批，
   * 越界仍在本地确认"，于是用户选了完全访问、却被越界框和「命令看不懂」框反复拦住 ——
   * 档位名称与实际行为对不上，是本轮用户反馈的直接原因。</p>
   *
   * <p>这个分支放在 deny 之后、越界判定之前，所以仍有三道闸不受影响：</p>
   * <ol>
   *   <li><b>deny 规则</b>（上面已抛）：用户显式写下的禁令，属于"拒绝"而非"授权"，
   *       不需要任何人点确认就已经生效。业界同口径：Claude Code 的
   *       {@code bypassPermissions} 下 deny 规则依然拦截。</li>
   *   <li><b>只读档</b>（上面已拦）：{@code fileAccess = readonly} 时非读操作一律拒，
   *       那是与审批强度正交的另一维。</li>
   *   <li><b>规则 ask</b> 也在本分支放行 —— 内建规则里 {@code .env} / {@code id_*} /
   *       {@code ~/.ssh} 都是 ask，完全访问下若仍逐个弹框，等于档位没生效
   *       （开发场景里 .env 出现在工作目录里是常态）。</li>
   * </ol>
   *
   * <p>代价必须说清：此档位下 AI 可读写本机任意路径、执行任意命令，没有任何人工闸门。
   * 用户侧文案（设置面板 + 提权确认框）已同步改成这个口径。</p>
   */
  if (getApprovalPolicy() === 'never') {
    return results.map((r) => r.safePath)
  }

  const violations = results
    .map((res, i) => ({ res, check: checks[i] }))
    .filter((v) => v.res.error !== null)

  // ② ask：即使在工作目录内也要问（`.env`、`~/.ssh` 这类）。
  const ruleAsk = checks.filter((c) => ruleOf(c)?.verdict === 'ask')

  if (violations.length === 0 && ruleAsk.length === 0) return results.map((r) => r.safePath)

  // 两类违规必须分开处理：
  //  - hard：确定在根外（绝对路径、上跳、盘符穿越）—— 维持原有策略，越过权限就拒；
  //  - soft：静态推不出来（变量展开、内联脚本）—— 确认一次即可，不再硬拒。
  const hard = violations.filter((v) => !v.check.uncertain)
  const soft = violations.filter((v) => v.check.uncertain)

  /**
   * 审批卡上已经批准过的目标：不再问第二遍。
   *
   * <p>只对**这一次动作**生效（登记表一次性消费，键含命令全文与工作目录）。
   * 路径是否越界的判定没有被跳过 —— 上面已经算完了；这里省的只是"再问一遍"。</p>
   */
  const preApprovedTarget = preApproval
    ? (target: string): boolean => {
        const key = normalizeForCompare(target)
        return preApproval.targets.some((t) => normalizeForCompare(t.path) === key)
      }
    : null

  /** 待确认清单：规则要求问的 + 越界且规则未明确放行的。 */
  const pending: { kind: SandboxOpKind; target: string; fromRule: boolean }[] = []

  for (const c of ruleAsk) {
    pending.push({ kind: c.kind as SandboxOpKind, target: c.target, fromRule: true })
  }

  if (hard.length > 0) {
    // 只读档：越界一律拒。只读没有「可授权的空间」，问了也没意义。
    if (fileAccess === 'readonly') {
      const v = hard[0]
      throw new Error(v.check.denyMessage ?? v.res.error ?? '文件超出沙箱范围')
    }
    for (const v of hard) {
      const hit = ruleOf(v.check)
      if (hit?.verdict === 'allow') continue
      // 产品决定：读越界且没有规则明确要求问 → 不打扰（见 AUTHORIZATION 文档 15.1）。
      if (v.check.kind === 'read' && !hit) continue
      pending.push({ kind: v.check.kind as SandboxOpKind, target: v.check.target, fromRule: false })
    }
  }

  // 同一个目标可能既是「规则要求问」又是「越界」：只问一次，且按规则项处理
  // （规则项不写目录授权，否则一次允许就把整个目录永久放开）。
  const uniquePending = new Map<string, (typeof pending)[number]>()
  for (const item of pending) {
    const key = `${item.kind}|${normalizeForCompare(item.target)}`
    const prev = uniquePending.get(key)
    if (!prev || (!prev.fromRule && item.fromRule)) uniquePending.set(key, item)
  }
  const todo = Array.from(uniquePending.values())

  if (todo.length > 0) {
    // 同一次调用里同一个目录会重复出现（命令串里多个文件）：按目录归一后再问。
    const scoped = await Promise.all(
      todo.map(async (p) => ({ ...p, scope: await grantScopeOf(p.target) }))
    )
    const missing = scoped.filter(
      (s) => !hasGrant(s.scope, s.kind) && !preApprovedTarget?.(s.target)
    )

    if (missing.length > 0) {
      const missingKinds = Array.from(new Set(missing.map((s) => s.kind)))
      const anyRule = missing.some((s) => s.fromRule)
      const outcome = await confirmEscape(
        window,
        missing.map((s) => ({ kind: s.kind, target: s.target })),
        getApprovalPolicy(),
        missingKinds,
        preApproval ? 'new-target' : 'no-card',
        root,
        anyRule
          ? '这里出现在安全规则里（例如私钥目录、.env），所以每次都会确认一次，不会被记住。'
          : undefined
      )
      if (!outcome.approved) {
        // 超时和主动拒绝必须分开报：前者是「没人来得及点」，提示用户后重试是正当的；
        // 后者是用户明确否掉，再试只会重复弹框。
        throw new Error(
          outcome.expired
            ? approvalWaitExpiredMessage(missing[0].target, approvalWaitMs())
            : `用户拒绝了越界操作：${missing[0].target}。\n` +
                `如需访问工作目录外的内容，请先向用户说明用途，` +
                `或请用户把工作目录切换到该路径后重试。`
        )
      }
      // 只有"范围越界"的放行才写成目录授权；规则命中项**不记** ——
      // 否则一次点「允许」就把整个 ~/.ssh 的读取永久放开了。
      const byScope = new Map<string, SandboxOpKind[]>()
      for (const s of missing) {
        if (s.fromRule) continue
        const kinds = byScope.get(s.scope) ?? []
        if (!kinds.includes(s.kind)) kinds.push(s.kind)
        byScope.set(s.scope, kinds)
      }
      for (const [scope, kinds] of Array.from(byScope.entries())) addGrant(scope, kinds)
    }
  }

  if (soft.length > 0) {
    // 卡上已批准的目标先摘掉：用户的**最新**明确决定优先级高于本会话早先的拒绝。
    // 不这么做会出现「刚在卡上点了允许，执行时却被记着的旧拒绝挡掉」——那比多问一次更难解释。
    const actionable = preApprovedTarget ? soft.filter((v) => !preApprovedTarget(v.check.target)) : soft
    // 本会话已拒绝过的目标：直接拒，不再弹框（模型常见行为是原样重试）
    const deniedBefore = actionable.find((v) => targetDecisionOf(v.check.target) === 'deny')
    if (deniedBefore) {
      throw new Error(uncertainRejectionMessage(deniedBefore.check.target, 'denied-before'))
    }
    // 同一目标在本会话确认过就不再问：一条长命令里常有多个变量，逐条弹窗没法用。
    const pending = actionable.filter((v) => targetDecisionOf(v.check.target) !== 'allow')
    if (pending.length > 0) {
      const outcome = await confirmUncertain(
        window,
        pending.map((v) => v.check.target)
      )
      if (!outcome.approved) {
        // 只有「用户主动拒绝」才记进本会话黑名单；超时是没人来得及点，
        // 记黑名单会让用户补点同意后依然被自拒，等于把一次走神变成永久封禁。
        if (!outcome.expired) {
          for (const v of pending) addTargetDecision(v.check.target, 'deny')
        }
        throw new Error(
          outcome.expired
            ? approvalWaitExpiredMessage(pending[0].check.target, approvalWaitMs())
            : uncertainRejectionMessage(pending[0].check.target, 'cancelled')
        )
      }
      for (const v of pending) addTargetDecision(v.check.target, 'allow')
    }
  }

  return results.map((r) => r.safePath)
}

/** 确认框的等待时长（毫秒），取用户配置（默认 120 秒，设置页可改）。 */
function confirmTimeoutMs(): number {
  return getConfirmTimeoutSec() * 1000
}

/**
 * 审批等待时长（毫秒）**完全由用户的沙箱设置决定**，不再硬压成固定值。
 *
 * <p>原先这里是 `Math.min(配置, 25s)`：25 秒是为了躲开后端 30 秒的工具窗口，
 * 代价是用户设了 120 秒也不生效。现在改成反过来 —— 用户设多少就等多少，
 * 客户端把这个值随发消息请求上行（`approvalWaitMs`），后端据此把该轮的工具窗口
 * 放宽到「审批等待 + 5 秒余量」，两边用同一个数，既尊重设置也不会把「等人」
 * 误判成「工具超时」。</p>
 *
 * <p>后端窗口有 300 秒的硬顶：客户端上报离谱的值也不会把回合线程占死。</p>
 */
function approvalWaitMs(): number {
  return confirmTimeoutMs()
}

/** 审批等待超时（没人来得及点）的话术：与「用户主动拒绝」区分开。 */
function approvalWaitExpiredMessage(target: string, waitMs: number): string {
  return (
    `需要用户确认才能访问：${target}，但等待确认超过 ${Math.round(waitMs / 1000)} 秒，`
    + `操作未执行（不是用户拒绝，是没人来得及点）。\n`
    + `请提示用户在客户端点击「允许」后重新调用；不要原样重复调用同一工具。`
  )
}

/**
 * 「静态不确定的命令」被拒时回给模型的话术。
 *
 * 关键不是告诉它「被拒了」，而是告诉它**下一步该怎么改写**：
 * 只说「用户取消了」，模型最常见的反应是原样重试，用户就会反复看到同一个弹窗。
 */
function uncertainRejectionMessage(
  target: string,
  reason: 'cancelled' | 'denied-before'
): string {
  const head =
    reason === 'cancelled'
      ? `命令未执行：用户取消了无法静态校验的目标「${target}」。`
      : `命令未执行：目标「${target}」在本会话中已被拒绝过，不再重复询问。`
  return (
    `${head}\n` +
    `请换一种写法，不要原样重试：\n` +
    `1) 读写文件优先用 read_file / write_file / edit_file 工具，并传明确的路径；\n` +
    `2) 命令里把变量展开、循环变量或内联脚本换成显式路径（例如把 $f 换成具体文件名）；\n` +
    `3) 确实需要这条命令时，先向用户说明它要访问哪些路径、为什么，再请用户确认。`
  )
}

/**
 * 取发起操作的 webContents。拿不到就**按拒绝处理**。
 *
 * 刻意不回落到 `BrowserWindow.getFocusedWindow()`：焦点窗口可能是另一个会话，
 * 把 A 会话的越界确认摆到 B 会话上，用户会在错误的上下文里做授权决定。
 * 没有可信的宿主窗口，就不该产生授权。
 */
function requestingContents(window: BrowserWindow | null): Electron.WebContents | null {
  return window?.webContents ?? null
}

/**
 * 确认「静态无法校验的命令」。
 *
 * 与 confirmEscape 的区别：那个是「确知越界，问你要不要越」，这个是「工具看不懂，
 * 请你判断」。所以文案要说清风险，默认按钮选「取消」。
 */
async function confirmUncertain(
  window: BrowserWindow | null,
  targets: string[]
): Promise<ConfirmOutcome> {
  return askConfirm(requestingContents(window), {
    id: newConfirmId(),
    reason: 'uncertain',
    targets: targets.map((t) => ({ kind: 'command' as const, target: t })),
    grantKinds: [],
    timeoutMs: approvalWaitMs()
  })
}

/**
 * 越界操作的确认。
 *
 * @param grantKinds 允许后要写入授权的操作类型。**只传本次缺失的那些**：
 *                   已经授权过的类型不再重复授予，也不在弹框里重复罗列。
 * @param approval   只影响文案：审批策略是「全部免确认」时，用户有权知道
 *                   "免掉的只是后端逐次审批，越界仍会在这里问"。
 */
async function confirmEscape(
  window: BrowserWindow | null,
  violations: { kind: OpKind; target: string }[],
  approval: ApprovalPolicy = 'danger-only',
  grantKinds: SandboxOpKind[] = [],
  /** 为什么还会弹这个框：没有卡，或卡上没覆盖到现在发现的目标。 */
  why?: 'no-card' | 'new-target',
  /** 当前会话的工作目录：框里要显示这条基准线。 */
  workspace?: string,
  /** 调用方补充的说明（例如"这是安全规则命中的位置，不会被记住"）。 */
  extraNote?: string
): Promise<ConfirmOutcome> {
  // 用户最怕的是"我明明点过允许，为什么又问我"。所以每一处**只能**问一次，而且
  // 必须说清这一次为什么又出现：是压根没有审批卡，还是执行时发现了卡上没列出的新目标。
  //
  // 注：`approval === 'never'`（完全访问）走不到这里 —— `authorize` 在越界判定前就
  // 直接放行了。参数保留是因为它同时服务于 future 的其它入口，别在调用点传错档位。
  const notes = [
    why === 'no-card'
      ? '这个工具不在审批名单里（或当前档位不逐次审批），所以只能在这里确认一次。'
      : null,
    why === 'new-target'
      ? '执行时发现了审批卡上未列出的目标，需要你单独确认。'
      : null,
    extraNote ?? null
  ].filter((n): n is string => Boolean(n))

  return askConfirm(requestingContents(window), {
    id: newConfirmId(),
    reason: 'escape',
    targets: violations.map((v) => ({ kind: v.kind, target: v.target })),
    grantKinds,
    timeoutMs: approvalWaitMs(),
    note: notes.length ? notes.join('\n') : undefined,
    workspace
  })
}

// ---------------------------------------------------------------------------
// 命令串路径逃逸检测
// ---------------------------------------------------------------------------

/**
 * 命令串扫描的**结论**：目标 + 判越界的理由。执行层据此拒绝，不得重新解析目标。
 *  - `out-of-scope`：解析后落在沙箱根外；
 *  - `dynamic`：含 shell 展开，落点静态不可知（解析它等于给出一个假的「范围内」结论）。
 */
interface ScanFinding {
  target: string
  /**
   * out-of-scope   = 确定落在根外（硬性违规，按档位处理）；
   * dynamic        = 含 shell 展开，落点推不出来（走确认）；
   * uncertain-script = 内联脚本里的绝对路径，可能是真实访问也可能是字符串字面量（走确认）。
   */
  reason: 'out-of-scope' | 'dynamic' | 'uncertain-script'
}

/**
 * 从一段脚本里提取**绝对路径字面量**（盘符路径与 UNC）。
 *
 * 为什么只取绝对路径：它们在 Windows 上不存在「相对谁」的歧义，判定准确；
 * 相对路径碎片（`findstr` 的 `video/x-msvideo`、python 代码里的 `a/b.py`）
 * 正是此前误伤的主要来源，一律不取。
 *
 * 存在的意义：分词后「含引号的整段脚本」会被 isPathShaped 整体跳过（避免误伤），
 * 于是 `open('C:/Users/x/…/id_rsa')` 这类真实越界会漏掉，这里把它补回来。
 */
function extractAbsolutePaths(text: string): string[] {
  const out = new Set<string>()
  const patterns = [
    // 盘符路径：C:\a\b、C:/a/b；遇到空白/引号/括号等终止
    /[A-Za-z]:[\\/][^\s'"()<>|,;]*/g,
    // UNC：\\server\share
    /\\\\[^\s'"()<>|,;]+/g
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m[0].length >= 3) out.add(m[0])
    }
  }
  return Array.from(out)
}

/**
 * 启发式扫描命令串中的路径型 token，返回「无法保证落在沙箱根内」的目标及其理由。
 *
 * 判定规则（任一条成立即视为不可保证）：
 *  - 路径型 token 含 shell 展开（`%VAR%` / `$VAR`）：展开结果在调用点无法静态解析，
 *    「保证在沙箱内」这一承诺不成立 —— 如 `%USERPROFILE%\notes.txt` 会被 cmd 展开到用户目录；
 *  - 绝对路径落在根外：存在与否都不构成「在范围内」的证据，不再要求真实存在；
 *  - 含 `..`（显式上跳）；
 *  - 相对路径解析后落在根外（含 `~` 展开、符号链接指向根外）。
 *
 * 只有路径型 token 参与判定，`git commit -m "fix a/b"` 这类普通参数不会被误伤。
 * 真正的系统级隔离需要 OS 层沙箱，非本层职责。
 */
/**
 * 命令串分词：按空白与 shell 元字符切分，但**引号内的内容整体保留**（引号本身剥掉）。
 *
 * 旧实现是 `command.split(/[\s;|&()<>"'`]+/)`，它不认引号结构，会把带引号的参数切碎：
 *   - `findstr /c:"splitext"` → 切成 `/c:` 与 `splitext`，`/c:` 又被当绝对路径拒掉；
 *   - `python -c "open('a/b.py')"` → 代码被切成碎片，碎片含 `/` 就按路径判定。
 * 分词不认识引号，后面的路径判定就全是在猜，这是这类误伤的源头。
 */
function tokenizeCommand(command: string): string[] {
  const out: string[] = []
  let buf = ''
  let quote: '"' | "'" | null = null
  const flush = (): void => {
    if (buf) {
      out.push(buf)
      buf = ''
    }
  }
  for (const ch of command) {
    if (quote) {
      // 引号内不再切分（含空格、分号、括号），只等配对引号收尾
      if (ch === quote) quote = null
      else buf += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/[\s;|&()<>`]/.test(ch)) {
      flush()
      continue
    }
    buf += ch
  }
  flush()
  return out
}

/**
 * 纯转义序列（`\r\n`、`\t`、`\0`…）：是字符串字面量内容，不是路径。
 * 不排除的话，`print('\r\n')` 里的 `\r\n` 会因「含反斜杠」被当相对路径，
 * 又在 Windows 上被解析成盘符根下的 `C:\r\n`，直接判越界。
 */
function isEscapeSequence(token: string): boolean {
  return /^(?:\\[nrtbfv0'"`\\])+$/.test(token)
}

async function findEscapingCommandPaths(
  command: string,
  cwd: string,
  root: string
): Promise<ScanFinding[]> {
  let rootNorm = normalizeForCompare(root)
  try {
    rootNorm = normalizeForCompare(await realpath(root))
  } catch {
    // 根不可解析：保持词法比较
  }

  const out: ScanFinding[] = []
  const tokens = tokenizeCommand(command)
  for (const rawToken of tokens) {
    // 引号内的整段脚本：额外扫一遍其中的**绝对路径字面量**。
    // 触发条件是「含代码/引号特征」——这类 token 会被下面的逐片判定整体跳过
    // （isPathShaped 的排除规则），于是 open('C:/Users/…/id_rsa') 这类真实越界会漏掉。
    // 不含这些特征的 token 交给逐片判定即可，避免同一路径被重复上报。
    if (/[\s'"(),;=`]/.test(rawToken)) {
      for (const abs of extractAbsolutePaths(rawToken)) {
        const absNorm = normalizeForCompare(abs)
        const relAbs = relative(rootNorm, absNorm)
        const inside =
          relAbs === '' ||
          (!relAbs.startsWith(`..${sep}`) && relAbs !== '..' && !isAbsolute(relAbs))
        if (!inside) out.push({ target: abs, reason: 'uncertain-script' })
      }
    }
    // 引号内的整段脚本会以「一个含空格的 token」出现，必须再按空白切一次，
    // 才能检出藏在脚本里的越界目标（`powershell -Command "Get-Content $env:USERPROFILE\.ssh\config"`）。
    // 会不会把代码切碎后误判？由 isPathShaped 的排除规则兜住：含括号/引号/逗号的
    // 代码片段不会被当成路径，所以 `open('a/b.py')` 这类碎片会被安全跳过。
    for (const rawPiece of rawToken.split(/\s+/)) {
      // `$c=Get-Content …` / `$x=…`：左值是变量名，不是文件目标，只校验 `=` 右侧。
      // 不做这层剥离时，整个 `$c=Get-Content` 会因「以 $ 开头」被当成动态展开而拒掉。
      const assign = rawPiece.match(/^\$[A-Za-z_][A-Za-z0-9_]*=(.*)$/)
      const token = assign ? assign[1] : rawPiece
      if (!token) continue
      // URL：跳过（http:// 等）
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) continue
      // 纯转义序列（`\r\n`）：字符串内容，不是路径
      if (isEscapeSequence(token)) continue
      const cls = classifyCommandToken(token)
      // 纯开关（`-rf` / `--prefix` / win32 的 `/c` `/all`）：不是路径，跳过。
      if (cls.kind === 'switch') continue
      const value = cls.value
      // shell 展开静态不可解析：无法证明落在沙箱内，直接判越界（理由记 dynamic）。
      if (hasShellExpansion(value)) {
        out.push({ target: value, reason: 'dynamic' })
        continue
      }
      // 只有形如文件系统路径的值才进入越界判定；普通参数与裸文件名不参与。
      if (!isPathShaped(value)) continue
      if (isSafeSink(value)) continue

      const candidate = value.startsWith('~')
        ? join(homedir(), value.slice(1))
        : isAbsolute(value)
          ? value
          : resolve(cwd, value)

      const candNorm = normalizeForCompare(candidate)
      const rel = relative(rootNorm, candNorm)
      const isInside =
        rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
      // 分类器已把非路径 token 挡在外面，故解析到根外即判逃逸：绝对路径、盘符相对路径
      // （`C:file`）、显式上跳（`..`）与 `~` 展开都不再需要额外放宽条件 —— 此前的那些
      // 「放宽」正是漏检 `-o=<path>` 与盘符相对路径的来源。
      if (!isInside) out.push({ target: candidate, reason: 'out-of-scope' })
    }
  }
  return out
}

/** 命令 token 的分类：纯开关、内联带值的开关（取其值）、或普通值。 */
type CommandToken = { kind: 'switch' } | { kind: 'value'; value: string }

/** `-x` / `--long`（不含 `=`）与 `-o=<value>`。 */
const DASH_SWITCH = /^-{1,2}[A-Za-z][A-Za-z0-9_-]*$/
const DASH_SWITCH_VALUE = /^-{1,2}[A-Za-z][A-Za-z0-9_-]*=(.*)$/
/**
 * win32 的 `/x` / `/all`（不含分隔符）与 `/x=<value>`、`/c:<value>`；POSIX 下 `/x` 是绝对路径，不能当开关。
 * 补 `:` 分隔是因为 `findstr /c:"pattern"` 这类写法很常见，引号被分词剥掉后成 `/c:pattern`，
 * 不认它就会落到「含 `/` → 绝对路径」的判定里被拒。
 */
const SLASH_SWITCH = /^\/[A-Za-z][A-Za-z0-9?]*$/
const SLASH_SWITCH_VALUE = /^\/[A-Za-z][A-Za-z0-9?]*[=:](.*)$/

/**
 * 把一个 token 归类，避免「开关」被误当成路径（此前 `/c` 因 `path.isAbsolute('/c') === true`
 * 被判成绝对路径，导致 `cmd /c`、`ipconfig /all` 等在 standard 档被硬拒）。
 * <ul>
 *   <li>`-rf`、`--prefix`、win32 的 `/c` `/all` → 纯开关，跳过；</li>
 *   <li>`-o=<path>`、`--config=<path>`、win32 的 `/x=<path>` → 只校验 `=` 右侧的值；</li>
 *   <li>其余按普通值处理。</li>
 * </ul>
 * 斜杠开关只在 win32 判定：POSIX 下 `/x` 是绝对路径，必须继续按路径校验。
 */
function classifyCommandToken(token: string): CommandToken {
  const dashValue = token.match(DASH_SWITCH_VALUE)
  if (dashValue) return { kind: 'value', value: dashValue[1] }
  if (process.platform === 'win32') {
    const slashValue = token.match(SLASH_SWITCH_VALUE)
    if (slashValue) return { kind: 'value', value: slashValue[1] }
  }
  if (DASH_SWITCH.test(token)) return { kind: 'switch' }
  if (process.platform === 'win32' && SLASH_SWITCH.test(token)) return { kind: 'switch' }
  return { kind: 'value', value: token }
}

/**
 * 值 token 是否形如文件系统路径：含分隔符、以 `~` 开头、或有盘符前缀（含 `C:file` 这种
 * 盘符相对路径）。只有形如路径的值才进入越界判定 —— 普通参数与裸文件名一律不参与，
 * 从源头避免把开关、或文件名里的 `$`/`%` 误判成越界路径。
 */
function isPathShaped(value: string): boolean {
  // 含空白、引号或代码/表达式字符的值不是路径：被引号包住的整段脚本
  // （`python -c "…"`、`powershell -Command "…"`）就是这种形态，
  // 不排除的话它会被当成一个巨大路径去解析，于是「含 / 就是越界」。
  // 取舍：脚本内部的路径不再被静态检出 —— 宁可漏检这一种，
  // 也不能把每一段正常脚本都误判成越界（cwd 与高危命令仍由其他层兜住）。
  if (/[\s'"(),;=`]/.test(value)) return false
  return /[\\/]/.test(value) || value.startsWith('~') || /^[A-Za-z]:/.test(value)
}

/**
 * 值 token 是否含「调用点无法静态解析」的 shell 展开：cmd 的 `%VAR%`、POSIX 的 `$VAR`/`${VAR}`。
 * 这类值只有 shell 真正执行时才成形，因此无法证明它落在沙箱内。
 *
 * <p>只在两种位置认定展开，避免把普通文件名里的 `$`/`%` 当成展开（如 `a$config.txt`、
 * `100%x%y.txt`）：变量引用出现在 token 开头，或该 token 本身是路径形态。</p>
 */
function hasShellExpansion(value: string): boolean {
  // 只有「本身像路径、且含变量展开」的值才可能构成越界目标（`$env:TEMP\x`、`%APPDATA%\a`）。
  // 单独一个 `$f`（foreach 的迭代变量）虽然静态不可知，但把它一律判越界会误伤
  // 所有 PowerShell 脚本 —— 这正是用户反馈的典型故障，故不再对纯变量引用报错。
  if (!isPathShaped(value)) return false
  return /%[A-Za-z_][A-Za-z0-9_]*%/.test(value) || /\$\{?[A-Za-z_]/.test(value)
}

// ---------------------------------------------------------------------------
// Handler: dialog:select-folder / sandbox state
// ---------------------------------------------------------------------------

/**
 * 只负责弹出目录选择框并返回所选路径。沙箱根的设置与校验统一走
 * `sandbox:set-project`，避免两条路径各自维护状态。
 */
async function handleSelectFolder(
  event: Electron.IpcMainInvokeEvent
): Promise<{ canceled: boolean; path?: string }> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const opts: Electron.OpenDialogOptions = {
    title: '选择项目文件夹',
    properties: ['openDirectory']
  }
  const result = win
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts)
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true }
  }
  return { canceled: false, path: result.filePaths[0] }
}

/**
 * 读取单个附件：按字节上限读前缀，做二进制探测，再按 UTF-8→GBK 解码。
 * 不走沙箱校验——文件由用户在系统对话框里显式点选，属用户主动授权。
 */
async function readAttachment(
  absPath: string
): Promise<{ content: string; truncated: boolean; language: string; size: number }> {
  const st = await stat(absPath)
  if (!st.isFile()) throw new Error('不是普通文件')

  const readLen = Math.min(st.size, MAX_ATTACHMENT_BYTES)
  const fh = await open(absPath, 'r')
  let buf: Buffer
  try {
    buf = Buffer.alloc(readLen)
    await fh.read(buf, 0, readLen, 0)
  } finally {
    await fh.close()
  }
  if (buf.includes(0)) throw new Error('二进制文件，暂不支持')

  const truncated = st.size > MAX_ATTACHMENT_BYTES
  return {
    content: decodeOutput(buf, truncated),
    truncated,
    language: languageForPath(absPath),
    size: st.size
  }
}

/**
 * 弹出系统选文件框（可多选），读取选中文件内容返回给渲染层。
 * 仅文本类文件可附加；二进制、超数量、读取失败的文件进入 skipped 明细，不中断其余文件。
 */
async function handleSelectFiles(
  event: Electron.IpcMainInvokeEvent
): Promise<SelectFilesResult> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const opts: Electron.OpenDialogOptions = {
    title: '选择要附加的文件',
    properties: ['openFile', 'multiSelections']
  }
  const result = win
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts)
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, files: [], skipped: [] }
  }

  const files: AttachmentFile[] = []
  const skipped: { name: string; reason: string }[] = []
  const nameOf = (p: string): string => p.split(/[\\/]/).pop() ?? p

  for (const p of result.filePaths.slice(0, MAX_ATTACHMENT_FILES)) {
    try {
      const { content, truncated, language, size } = await readAttachment(p)
      files.push({ name: nameOf(p), path: p, language, content, size, truncated })
    } catch (e) {
      skipped.push({ name: nameOf(p), reason: e instanceof Error ? e.message : '读取失败' })
    }
  }
  if (result.filePaths.length > MAX_ATTACHMENT_FILES) {
    for (const p of result.filePaths.slice(MAX_ATTACHMENT_FILES)) {
      skipped.push({ name: nameOf(p), reason: `一次最多附加 ${MAX_ATTACHMENT_FILES} 个文件` })
    }
  }
  return { canceled: false, files, skipped }
}

async function handleSetProject(
  _event: Electron.IpcMainInvokeEvent,
  path: string | null
): Promise<{ ok: boolean; projectPath: string | null; error?: string }> {
  const generation = ++projectSelectionGeneration
  // 此处只更新界面选择；后台会话已绑定的根不受影响。
  if (!path || !path.trim()) {
    userSelectedRoot = null
    revokeAllGrants()
    clearSessionDecisions()
    return { ok: true, projectPath: null }
  }
  const res = await validateUserRoot(path)
  if (generation !== projectSelectionGeneration) return { ok: false, projectPath: userSelectedRoot, error: '目录选择已更新' }
  if ('error' in res) {
    // 非法根：保持当前根不变，把错误回给渲染层提示。
    return { ok: false, projectPath: userSelectedRoot, error: res.error }
  }
  userSelectedRoot = res.root
  // 换了工作目录：旧的越界授权不再适用，重新起算。
  revokeAllGrants()
  clearSessionDecisions()
  return { ok: true, projectPath: userSelectedRoot }
}

/**
 * 「放宽」类权限变更的原生确认。
 *
 * <p>与 {@link handleSetPermission} 同一条信任线：渲染层的点击可能被攻破方伪造，
 * 系统对话框上的点击不行。所以**任何**「以后不用再问」的入口都必须过这里 ——
 * 切到可写、切到免审批、加一条 allow 规则。少一道，那条通道就成了绕过提权的后门。</p>
 *
 * <p>收紧方向（→ 只读、→ 需要审批、删规则）一律不确认：用户不会因为把权限
 * 收得更紧而受害，多弹一个框只会让人不敢收。</p>
 */
async function confirmElevation(
  event: Electron.IpcMainInvokeEvent,
  detail: string
): Promise<boolean> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const opts: Electron.MessageBoxOptions = {
    type: 'warning',
    title: '权限变更确认',
    message: '放宽 AI 的操作权限？',
    detail,
    buttons: ['允许', '取消'],
    defaultId: 1,
    cancelId: 1
  }
  const result = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  return result.response === 0
}

/**
 * 提权确认框的正文（两处入口共用：切三档 {@link handleSetPermission} 与切两维
 * {@link handleSetMode} 的 IPC 通道）。
 *
 * <p>抽出来是因为这两处文案曾经各写一份、只改一处就漂移。完全访问的代价必须说准：
 * 那个系统对话框是用户最后一次看到"从此没有任何闸门"的机会。</p>
 */
function wideningDetail(
  wideningAccess: boolean,
  wideningApproval: boolean,
  nextPolicy: ApprovalPolicy
): string {
  const lines: string[] = []
  if (wideningAccess) lines.push('· 允许修改工作目录内的文件、执行命令')
  if (wideningApproval) lines.push('· 敏感工具不再请求后端审批')
  const tail =
    nextPolicy === 'never'
      ? '· 不再确认越界访问：AI 可读写本机任意路径、执行任意命令，没有任何人工闸门。\n' +
        '安全规则里被设为「拒绝」的位置仍会拒绝；只读档的写限制不受影响。'
      : '访问工作目录之外时仍会逐次请你确认。'
  return `${lines.join('\n')}\n\n${tail}`
}

/**
 * 切换沙箱档位。升级到「完全访问」必须经主进程原生确认弹窗。
 *
 * <p><b>为什么不能只信渲染层</b>：档位状态虽由主进程持有，但入口若无条件执行，
 * 渲染层一旦被攻破即可静默把沙箱开到 full，整个路径/命令沙箱形同虚设
 * （2026-10-13 审查 W-6）。原生弹窗在主进程弹出、由用户在系统对话框上点击，
 * 被攻破的渲染层无法伪造这一次点击 —— 与 {@link confirmEscape} 同一信任模型。
 * 降级（full → standard/readonly）是收紧，无需确认。
 */
async function handleSetPermission(
  event: Electron.IpcMainInvokeEvent,
  level: SandboxPermission
): Promise<{ ok: boolean; permission: SandboxPermission }> {
  if (level !== 'readonly' && level !== 'standard' && level !== 'full') {
    return { ok: false, permission: getLegacyPermission() }
  }

  // 任何**放宽**都要原生确认，不只是 full。
  //
  // 旧实现只在升到 full 时确认，于是 `readonly → standard`（= 放开写文件）是一次
  // 静默的提权：渲染层被攻破后调一次 IPC 就能写盘，而 full 那条路反而有弹窗挡着。
  // 现在两维都检查：写权限放开、审批强度放开，各自都要过系统对话框。
  const split = splitLegacyPermission(level)
  const wideningAccess = split.fileAccess === 'write' && getFileAccess() === 'readonly'
  const wideningApproval =
    split.approvalPolicy === 'never' && getApprovalPolicy() !== 'never'
  if (wideningAccess || wideningApproval) {
    const ok = await confirmElevation(
      event,
      wideningDetail(wideningAccess, wideningApproval, split.approvalPolicy)
    )
    if (!ok) return { ok: false, permission: getLegacyPermission() }
  }

  const before = getLegacyPermission()
  // 三档在这里被映射到「文件访问 + 审批强度」两维；落盘与收紧时清空授权都在 policy 内部。
  setLegacyPermission(level)
  // 命令扫描的「已确认/已拒绝」记忆按档位复位：换了信任级别，旧结论不再适用。
  if (before !== getLegacyPermission()) clearSessionDecisions()
  return { ok: true, permission: getLegacyPermission() }
}

// ---------------------------------------------------------------------------
// Handler: sandbox:set-session-workspace
// 未选择项目文件夹时，为每个会话分配一个隔离的默认工作目录：
//   <userData>/work-mode-projects/<conversationId>
// 只登记并返回该会话的目录，不再改全局根（全局根会让所有会话串到同一个目录）。
// ---------------------------------------------------------------------------

async function handleSetSessionWorkspace(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number,
  requestedRoot?: string | null
): Promise<{ ok: boolean; path: string | null; created: boolean; error?: string }> {
  try {
    if (!Number.isInteger(conversationId)) {
      return { ok: false, path: null, created: false, error: '无效的会话参数' }
    }
    // 仅回合开始时可显式重绑；界面选择变化不会改变已绑定的后台会话。
    if (requestedRoot !== undefined) {
      if (requestedRoot) {
        const checked = await validateUserRoot(requestedRoot)
        if ('error' in checked) throw new Error(checked.error)
        sessionRoots.set(conversationId, checked.root)
      } else {
        sessionRoots.set(conversationId, join(defaultWorkspaceRoot(), String(conversationId)))
      }
    }
    // 会话 id 为全局自增主键，天然唯一，直接作为目录名隔离各会话。
    const existing = sessionRoots.get(conversationId)
    const dir = existing ?? userSelectedRoot ?? join(defaultWorkspaceRoot(), String(conversationId))
    await mkdir(dir, { recursive: true })
    sessionRoots.set(conversationId, dir)
    return { ok: true, path: dir, created: existing === undefined }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, path: null, created: false, error: `创建会话工作目录失败：${msg}` }
  }
}

// ---------------------------------------------------------------------------
// Handler: sandbox:get-auto-workspace
// 未手选文件夹的会话共用的「自动创建」目录根（<userData>/work-mode-projects）。
// 侧栏分组只需要展示 / 打开这个父目录；每个会话的实际执行根仍是其下按会话 ID
// 隔离的子目录 —— 不能把多个会话绑到同一个根，否则互相可写、快照回退会串。
// ---------------------------------------------------------------------------

async function handleGetAutoWorkspace(): Promise<{
  ok: boolean
  path: string | null
  error?: string
}> {
  try {
    const dir = defaultWorkspaceRoot()
    await mkdir(dir, { recursive: true })
    return { ok: true, path: dir }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, path: null, error: `读取自动工作目录失败：${msg}` }
  }
}

// ---------------------------------------------------------------------------
// Handler: tool:read-file
// ---------------------------------------------------------------------------

/** 单次 read_file 返回的字符上限：留在后端单条 5 万字符硬限之内，避免被二次「头+尾」裁剪。 */
const MAX_READ_CHARS = 40_000
/**
 * read_file 读图片时单张允许交给模型的字节上限。
 *
 * <p>对话图片压缩后本就不超过 1.5MB；这里留 5MB 只为拦住「用户直接让 AI 读一张
 * 几十 MB 的原图」——base64 后还要再胖 1/3，整条请求会被网关拒掉。</p>
 */
const MAX_TOOL_IMAGE_BYTES = 5 * 1024 * 1024

/** read_file 认得的图片类型（与对话图片白名单一致：png/jpeg/webp）。 */
const TOOL_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
}

/** 单次 read_file 返回的行数上限（超长行的兜底）。 */
const MAX_READ_LINES = 2_000

/**
 * 按行分页切出可返回的一段。
 *
 * <p>存在的理由：后端对单条工具结果有 5 万字符/单条 token 硬限，超了会被裁成「头 70% + 尾 30%」。
 * 一旦文件超过这个体积，模型每次 read_file 拿到的都是同一份内容，它没有办法读到中间 ——
 * 只能原参数再读一次，于是撞上「相同工具 + 相同参数」重复护栏，整个子代理回合被终止。
 * 分页返回后模型能拿到明确的下一页 offset，第二次调用的参数就变了。</p>
 *
 * <p>小文件保持原样返回：不插入任何头部，避免给常规读取和逐字编辑加噪音。</p>
 */
function sliceTextByLines(text: string, offset?: number, limit?: number): string {
  if (text.length === 0) return ''
  const lines = text.split(/\r?\n/)
  const total = lines.length
  const hasPaging = offset != null || limit != null
  const oversize = text.length > MAX_READ_CHARS || total > MAX_READ_LINES
  if (!hasPaging && !oversize) return text

  const startLine =
    typeof offset === 'number' && Number.isFinite(offset) && offset >= 1
      ? Math.floor(offset)
      : 1
  const maxLines =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), MAX_READ_LINES)
      : MAX_READ_LINES

  if (startLine > total) {
    return `[行 ${startLine} 超出范围：文件共 ${total} 行]`
  }

  const kept: string[] = []
  let chars = 0
  let index = startLine - 1
  for (; index < total && kept.length < maxLines; index++) {
    const line = lines[index]
    const cost = line.length + 1
    if (kept.length > 0 && chars + cost > MAX_READ_CHARS) break
    if (kept.length === 0 && cost > MAX_READ_CHARS) {
      // 单行就超预算（压缩/生成产物）：只给前 MAX_READ_CHARS 字符，但仍推进一行，
      // 保证下一页 offset 一定前进 —— 否则模型会在这里原地重读。
      kept.push(line.slice(0, MAX_READ_CHARS))
      chars = MAX_READ_CHARS
      index++
      break
    }
    kept.push(line)
    chars += cost
  }

  const endLine = Math.max(startLine, index)
  const header = `[行 ${startLine}-${endLine} / 共 ${total} 行]`
  const more =
    endLine < total ? `\n…[未读完：继续读取请传 offset=${endLine + 1}]` : ''
  return `${header}\n${kept.join('\n')}${more}`
}

async function handleReadFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string,
  conversationId?: number,
  offset?: number,
  limit?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(filePath, 'filePath')
    if (err) throw new Error(err)

    const root = await resolveRootForConversation(conversationId)
    const absPath = resolveInProject(root, filePath)
    const [safePath] = await authorize(
      root,
      [{ target: absPath, kind: 'read' }],
      BrowserWindow.fromWebContents(event.sender),
      preApprovalOf('read_file', filePath, conversationId)
    )

    // 按字节读再解码：GBK 工程直接按 UTF-8 解会整篇变成替换符
    const buf = await readFile(safePath)

    // 图片：不转文本、不做 OCR，直接把字节交给模型看（与 Claude Code 的 Read 工具一致）。
    // 图片经 ToolExecutionResult.images 回传，后端在 tool 消息之后补一条 user 消息。
    const imageMime = TOOL_IMAGE_MIME[extname(safePath).toLowerCase()]
    if (imageMime) {
      if (buf.length > MAX_TOOL_IMAGE_BYTES) {
        throw new Error(
          `图片过大（${Math.round(buf.length / 1024 / 1024)}MB），超过 ${Math.round(
            MAX_TOOL_IMAGE_BYTES / 1024 / 1024
          )}MB 上限，无法交给模型查看；请先压缩后再读。`
        )
      }
      return {
        success: true,
        data: `[已读取图片 ${basename(safePath)}（${Math.round(buf.length / 1024)}KB），图片内容随后交给模型查看]`,
        images: [{ mime: imageMime, dataBase64: buf.toString('base64') }]
      }
    }

    // 二进制按文本读只会得到满屏乱码，明确拒绝比丢一堆 `�` 给模型更有用
    if (isLikelyBinary(buf)) {
      throw new Error(
        `read_file 只能读取文本文件：${basename(safePath)} 看起来是二进制（含 NUL 或不可打印字节）。` +
          `请改用命令行查看（如 certutil/type 预览），或读取对应的源文件。`
      )
    }
    return sliceTextByLines(decodeFileText(buf), offset, limit)
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:write-file
// ---------------------------------------------------------------------------

async function handleWriteFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string,
  content: string,
  conversationId?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const pathErr = validateNonEmptyString(filePath, 'filePath')
    if (pathErr) throw new Error(pathErr)
    if (typeof content !== 'string') {
      throw new Error('content must be a string')
    }

    const root = await resolveRootForConversation(conversationId)
    const absPath = resolveInProject(root, filePath)
    const [safePath] = await authorize(
      root,
      [{ target: absPath, kind: 'write' }],
      BrowserWindow.fromWebContents(event.sender),
      preApprovalOf('write_file', filePath, conversationId)
    )

    // 记录旧内容（用于 diff）
    let oldContent: string | null = null
    try {
      oldContent = decodeFileText(await readFile(safePath))
    } catch {
      oldContent = null // 文件不存在 = 新增文件
    }

    // Create parent directories recursively if they don't exist
    await mkdir(dirname(safePath), { recursive: true })

    await writeFile(safePath, content, 'utf-8')
    trackFileChange(conversationId, root, safePath, oldContent, content)
    return content
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:edit-file
// ---------------------------------------------------------------------------

/**
 * 把任意行尾（CRLF / 裸 CR / LF）统一成 LF —— 只用于「匹配空间」，
 * 不直接落盘，落盘前会按文件原有风格转回（见 restoreEol）。
 */
function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * 第三级兜底：模型把换行当字符串内容双重转义了（JSON 里发来了字面的
 * 反斜杠+r+反斜杠+n，而不是回车换行字节）——这在模型 read 到 CRLF 文件后
 * 复现 oldText 时很常见。把这三种字面序列还原成真换行。
 */
function unescapeLiteralNewlines(text: string): string {
  return text.replace(/\\r\\n|\\n|\\r/g, '\n')
}

/**
 * 检测文件主导行尾：CRLF 行数过半即视为 CRLF 文件。全 LF 或无法判断时按 LF。
 */
function detectDominantEol(text: string): '\r\n' | '\n' {
  const crlfCount = (text.match(/\r\n/g) ?? []).length
  if (crlfCount === 0) return '\n'
  const totalLf = (text.match(/\n/g) ?? []).length
  const bareLfCount = totalLf - crlfCount
  return crlfCount >= bareLfCount ? '\r\n' : '\n'
}

/** 替换第一处命中（与原 String.replace 单次替换语义一致），未命中返回 null。 */
function spliceFirst(
  haystack: string,
  needle: string,
  replacement: string
): string | null {
  const index = haystack.indexOf(needle)
  if (index < 0) return null
  return (
    haystack.slice(0, index) +
    replacement +
    haystack.slice(index + needle.length)
  )
}

interface EditMatch {
  /** 替换后的全文（可能仍是 LF 归一化形态，由调用方按 tier 决定是否转 EOL）。 */
  modified: string
  /** 命中层级：1 精确；2 行尾归一；3 字面转义还原。 */
  tier: 1 | 2 | 3
}

/**
 * oldText 三级降级匹配：
 * 1. 精确匹配（零行为变化，命中即原样返回）；
 * 2. 行尾归一化匹配（文件 CRLF、参数 LF 等真实换行差异）；
 * 3. 字面 \r\n 反转义匹配（模型双重转义）。
 *
 * 硬不变量：只有第 3 级命中时才对 newText 做反转义 —— 这样模型正常编辑
 * Java/JS 源码里的字符串字面量 `"\\r\\n"` 不会被误伤（那种情况第 1 级就命中了）。
 * 第 2、3 级的结果统一写回文件的主导行尾，编辑后不产生混合行尾文件。
 */
function applyEditMatch(
  fileContent: string,
  oldText: string,
  newText: string
): EditMatch {
  const exact = spliceFirst(fileContent, oldText, newText)
  if (exact !== null) return { modified: exact, tier: 1 }

  const normalizedFile = normalizeEol(fileContent)

  const normalizedSplice = spliceFirst(
    normalizedFile,
    normalizeEol(oldText),
    normalizeEol(newText)
  )
  if (normalizedSplice !== null) return { modified: normalizedSplice, tier: 2 }

  const literalSplice = spliceFirst(
    normalizedFile,
    unescapeLiteralNewlines(normalizeEol(oldText)),
    unescapeLiteralNewlines(normalizeEol(newText))
  )
  if (literalSplice !== null) return { modified: literalSplice, tier: 3 }

  const preview = oldText.slice(0, 120).replace(/\s+/g, ' ')
  throw new Error(
    'oldText not found in file。' +
      `已尝试精确匹配、行尾归一（CRLF/LF）与字面 \\r\\n 还原均未命中。` +
      `oldText 长度 ${oldText.length}，开头 120 字符：「${preview}${oldText.length > 120 ? '…' : ''}」。` +
      '请重新 read_file 核对精确内容（含缩进/行尾）后重试。'
  )
}

async function handleEditFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string,
  oldText: string,
  newText: string,
  conversationId?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const pathErr = validateNonEmptyString(filePath, 'filePath')
    if (pathErr) throw new Error(pathErr)
    if (typeof oldText !== 'string') {
      throw new Error('oldText must be a string')
    }
    if (typeof newText !== 'string') {
      throw new Error('newText must be a string')
    }
    if (oldText.length === 0) {
      throw new Error('oldText must be a non-empty string')
    }

    const root = await resolveRootForConversation(conversationId)
    const absPath = resolveInProject(root, filePath)
    const [safePath] = await authorize(
      root,
      [{ target: absPath, kind: 'write' }],
      BrowserWindow.fromWebContents(event.sender),
      preApprovalOf('edit_file', filePath, conversationId)
    )

    const oldContent = decodeFileText(await readFile(safePath))

    // 三级降级匹配（精确 → 行尾归一 → 字面转义还原），全部未命中会带可操作
    // 提示抛错，模型可据此重新 read_file 自纠，而不是盲目重试。
    const match = applyEditMatch(oldContent, oldText, newText)
    let modified = match.modified
    // 第 1 级精确命中时保持字节级原样（含可能存在的混合行尾）；只有归一化
    // 参与过匹配时才把全文转回文件的主导行尾，杜绝编辑后产生混合 EOL。
    if (match.tier !== 1) {
      const dominant = detectDominantEol(oldContent)
      if (dominant === '\r\n') modified = modified.replace(/\n/g, '\r\n')
    }

    await writeFile(safePath, modified, 'utf-8')
    trackFileChange(conversationId, root, safePath, oldContent, modified)
    return modified
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:run-command
// ---------------------------------------------------------------------------

interface ExecResult {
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
function killProcessTree(child: ChildProcess): void {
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
interface RunningCommandEntry {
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

function currentCancelGeneration(conversationId: number | undefined): number {
  if (typeof conversationId !== 'number') return 0
  return cancelGenerationByConversation.get(conversationId) ?? 0
}

function registerRunningCommand(
  conversationId: number | undefined,
  entry: RunningCommandEntry
): void {
  if (typeof conversationId !== 'number') return
  const set = runningCommands.get(conversationId) ?? new Set<RunningCommandEntry>()
  set.add(entry)
  runningCommands.set(conversationId, set)
}

function unregisterRunningCommand(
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

/**
 * 解码子进程 / 文件内容的原始字节：优先严格 UTF-8，失败则回退 GBK。
 *
 * 根因：中文 Windows 控制台默认按本机代码页（GBK/936）输出，而 Node 默认按 UTF-8 解码，
 * 二者错位会把中文变成「锟斤拷」式乱码。命令已前置 `chcp 65001` 让多数工具改按 UTF-8 输出，
 * 但仍有个别工具固定按 GBK 输出，这里用「严格 UTF-8 → GBK」探测兜底。
 * Electron 主进程自带完整 ICU，`TextDecoder('gbk')` 可直接使用。
 *
 * @param truncated 该字节流是「按字节截断的前缀」时为 true。此时若严格 UTF-8 失败，
 *   会先尝试去掉尾部 1~3 字节再判定：能严格解码则说明只是多字节字符被切半（仍是 UTF-8），
 *   用非严格解码收尾；否则才按 GBK 处理，避免把被截断的 UTF-8 文件误判成 GBK 而整篇乱码。
 */
/**
 * 截断时「尾部」占交付上限的比例（其余留给开头）。
 *
 * <p>取 80%（头 20%）而不是各一半：命令输出里真正要用的信息几乎都压在尾部——错误堆栈、
 * 测试失败摘要、最终结果、退出前的告警；开头通常只是启动横幅。业界同一取向：WorkBuddy 的
 * `BASH_MAX_OUTPUT_LENGTH` 明确写「头 20% + 尾 80%」，Cursor 也有用户抱怨"砍掉开头丢了
 * 失败摘要"（他们砍的是开头，正好说明尾部更该多留）。</p>
 */
const TRUNCATE_TAIL_RATIO = 0.8

/**
 * 把过长的输出截断成「头 + 省略标注 + 尾」。
 *
 * 不做这一步的话，几 MB 的文本会原样穿过 IPC 进入渲染层，工具卡片要渲染几十万个
 * DOM 字符，整窗卡死（用户反馈的「输出很长会卡崩」正是这条路）。
 */
function clampOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  const headLen = Math.floor(MAX_OUTPUT_CHARS * (1 - TRUNCATE_TAIL_RATIO))
  const tailLen = MAX_OUTPUT_CHARS - headLen
  const head = text.slice(0, headLen)
  const tail = text.slice(-tailLen)
  const omitted = text.length - head.length - tail.length
  return (
    `${head}\n\n…[输出过长已截断：原始 ${text.length} 字符，省略中间 ${omitted} 字符；` +
    `已保留开头 20%、结尾 80%。完整内容用 get_task_output(taskId, cursor) 读取]…\n\n` +
    `${tail}`
  )
}

/**
 * 看起来是不是二进制：含 NUL，或不可打印控制字符占比过高。
 *
 * <p>为什么要拦：把 .class / .jar / 图片按文本读出来就是满屏 `�` 与方框，
 * 智能体会拿这堆乱码当源码去分析，用户也看不到任何有用信息。宁可明确报错，
 * 让它换 read_file 文本文件或用命令行工具。</p>
 */
function isLikelyBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192)
  if (n === 0) return false
  let control = 0
  for (let i = 0; i < n; i++) {
    const b = buf[i]
    if (b === 0) return true
    // 允许 \t(9) \n(10) \r(13) 与换页/退格等常见文本控制符，其余算可疑
    if (b < 7 || (b > 13 && b < 32)) control += 1
  }
  return control / n > 0.3
}

/**
 * 文本文件解码：严格 UTF-8 失败后退回 GBK/GB18030。
 *
 * <p>Windows 上的老工程（Java / C# / Delphi，以及大量中文注释的源码）常是 GBK；
 * 直接按 UTF-8 解会把每个汉字解成 `�`，智能体照着乱码分析，用户也看不懂。</p>
 *
 * <p>与命令输出的 {@link decodeOutput} 同一口径：先严格解码（能过就说明确实是 UTF-8），
 * 失败才退回 GBK，而不是反过来猜 —— 否则会把正常 UTF-8 文件误判成 GBK。</p>
 */
function decodeFileText(buf: Buffer): string {
  if (buf.length === 0) return ''
  // BOM 快速通道：按 BOM 指明的编码读，别让替换符干扰判断
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf-8')
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2))
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf)
    } catch {
      return buf.toString('utf-8')
    }
  }
}

function decodeOutput(buf: Buffer | undefined, truncated = false): string {
  if (!buf || buf.length === 0) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    if (truncated) {
      for (let trim = 1; trim <= 3 && trim < buf.length; trim++) {
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, buf.length - trim))
          return new TextDecoder('utf-8').decode(buf)
        } catch {
          // 继续尝试更短的尾部裁剪
        }
      }
    }
    try {
      return new TextDecoder('gbk').decode(buf)
    } catch {
      return buf.toString('utf-8')
    }
  }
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

interface CommandTask {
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
function clearSyncBuffers(task: CommandTask): void {
  task.syncStdout.length = 0
  task.syncStderr.length = 0
  task.syncBytes = 0
}

/**
 * 已结束任务超过上限时，按结束时间淘汰最老的（连同日志文件）。
 *
 * <p>只淘汰 `finished` 的任务：正在跑的任务不能因为"活得久"被拿走。</p>
 */
function evictFinishedTasks(): void {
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
function pruneStaleTaskLogs(): void {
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

function wakeTask(task: CommandTask): void {
  const wake = task.wake
  task.wake = undefined
  wake?.()
}

/** 等下一次输出/结束，最多等 waitMs（到期也正常返回，不抛错）。 */
function nextTaskEvent(task: CommandTask, waitMs: number): Promise<void> {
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

function backgroundTaskCount(conversationId?: number): { global: number; local: number } {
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
function appendTruncateNotice(task: CommandTask): void {
  task.logStream.write(TASK_LOG_TRUNCATE_NOTICE)
  task.bytesWritten += Buffer.byteLength(TASK_LOG_TRUNCATE_NOTICE)
}

/** 收一条输出：先落日志（全量，20MB 封顶），再追加内存副本（4MB 封顶）。 */
function appendTaskOutput(task: CommandTask, chunk: Buffer, isStderr: boolean): void {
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
function startCommandTask(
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
function finalizeTask(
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
function killTaskProcess(task: CommandTask, reason: 'timeout' | 'killed'): void {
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
async function waitForCommandOutcome(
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
function buildExecResult(task: CommandTask): ExecResult {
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
async function readTaskLog(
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
async function backgroundPayload(task: CommandTask): Promise<Record<string, unknown>> {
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

/**
 * `waitMs` 钳制：非有限值或非正数回退默认 60s，超出上限按 600s 处理，不报错。
 *
 * <p>「不报错」是刻意的：模型传 999999 本意是「能等多久等多久」，直接失败等于
 * 把一次正常的长任务轮询变成工具错误；钳成边界比报错有用。</p>
 */
export function clampTaskWait(waitMs?: number): number {
  if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs <= 0) {
    return DEFAULT_TASK_WAIT_MS
  }
  return Math.min(Math.max(waitMs, MIN_TASK_WAIT_MS), MAX_TASK_WAIT_MS)
}

async function handleGetTaskOutput(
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

async function handleKillTask(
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

function shouldAutoProvisionPython(): boolean {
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
async function autoProvisionPython(event: Electron.IpcMainInvokeEvent): Promise<boolean> {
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

/** 画像目标去重：同一路径只留一条，理由取先到的（扫描器的顺序本身就是从强到弱）。 */
function dedupeActionTargets(targets: ActionTarget[]): ActionTarget[] {
  const seen = new Set<string>()
  const out: ActionTarget[] = []
  for (const t of targets) {
    const key = `${normalizeForCompare(t.path)}|${t.reason}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

/** 文件类工具的"风险规格"：它的风险全在目标路径上，没有命令语义。 */
const FILE_ACTION_SPEC: Record<
  string,
  { op: SandboxOpKind; effect: 'read' | 'additive'; irreversible: boolean }
> = {
  read_file: { op: 'read', effect: 'read', irreversible: false },
  list_directory: { op: 'read', effect: 'read', irreversible: false },
  write_file: { op: 'write', effect: 'additive', irreversible: false },
  edit_file: { op: 'write', effect: 'additive', irreversible: false }
}

/** 从工具入参里取路径（renderer 侧允许 path / dirPath / filePath 三种写法）。 */
function pickPathArg(args: Record<string, unknown> | undefined): string | null {
  const v = args?.path ?? args?.dirPath ?? args?.filePath
  return typeof v === 'string' && v.trim() ? v : null
}

/**
 * 文件动作的绑定键：`工具 + 用户给的路径 + 会话`。
 *
 * <p>为什么会话要进键：相对路径在不同会话根下指向**不同文件**，
 * 少了这一段就会出现"A 会话批了 `a.txt`，B 会话的 `a.txt` 也算批过"。</p>
 */
function fileActionKey(tool: string, pathArg: string, conversationId?: number): string | null {
  if (typeof conversationId !== 'number') return null
  return actionKeyOf(tool, pathArg, `conv:${conversationId}`)
}

/**
 * 取出「这张卡已经批准过这个动作」的画像。
 *
 * <p>与 `handleRunCommand` 里的取用是同一个语义：一次性、按（工具 + 路径 + 会话）绑定。
 * 取不到就返回 null，`authorize` 照常走原有确认流程 —— 登记表坏了只损体验，不损安全。</p>
 */
function preApprovalOf(
  tool: string,
  pathArg: string,
  conversationId?: number
): ActionProfile | null {
  return takeApproval(fileActionKey(tool, pathArg, conversationId) ?? undefined, conversationId)
}

/** 文件类动作的画像：只回答"会不会跑到工作目录外"。 */
async function describeFileAction(
  req: DescribeActionRequest,
  spec: { op: SandboxOpKind; effect: 'read' | 'additive'; irreversible: boolean }
): Promise<DescribeActionResult> {
  const raw = pickPathArg(req.args)
  if (!raw) return { ok: false, error: '缺少路径参数' }
  const conversationId = req.conversationId
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) {
    return { ok: false, error: '缺少会话上下文' }
  }
  const classified = await classifyPathForConversation(conversationId, raw)
  if (!classified) return { ok: false, error: '无法解析会话根' }

  // 目标必须用 absPath：`authorize` 判越界时记录的正是这个值，两边不一致就永远对不上，
  // 用户点了允许照样会弹第二张卡。
  const targets: ActionTarget[] = classified.inScope
    ? []
    : [{ path: classified.absPath, reason: 'out-of-scope' }]

  const profile: ActionProfile = {
    kind: 'file',
    tool: req.tool,
    verb: null,
    command: raw,
    cwd: classified.root,
    targets,
    irreversible: spec.irreversible,
    effect: spec.effect,
    basis: 'schema',
    key: fileActionKey(req.tool, raw, conversationId) ?? ''
  }
  issueActionProfile(profile, conversationId)
  return { ok: true, profile }
}

/**
 * 扫出命令串里**命中路径规则**的目标（与是否越界无关）。
 *
 * <p>为什么需要它：文件工具的参数里有明确的路径，规则能直接判；而 `type .env`、
 * `cat ~/.ssh/id_rsa` 这类把路径塞在命令行里的，走的是完全另一条链路，
 * 规则碰不到。这条函数就是那道补丁 —— 规则不该因为表达方式不同而失效。</p>
 *
 * <p><b>按 write 判定</b>：一条命令里的 token 无法可靠区分读还是写（`type` 是读、
 * `del` 是删），取最严的那个维度。代价是 `type ~/.aws/config` 这种"读操作"也会问一次，
 * 比"删了才发现"便宜得多。</p>
 *
 * <p><b>裸文件名也算</b>：`type .env` 里的 `.env` 不是路径形态（没有分隔符），
 * 但它是这类攻击最典型的写法。规则表里全是具体文件名/扩展名，把普通参数也拿去匹配
 * 不会误伤（`npm run build` 里没有 token 会命中 `.env` / `id_` / `credentials`）。</p>
 */
export function findRulePathsInCommand(command: string, cwd: string): string[] {
  if (typeof command !== 'string' || !command.trim()) return []
  const out = new Set<string>()

  for (const rawToken of tokenizeCommand(command)) {
    for (const rawPiece of rawToken.split(/\s+/)) {
      // `$c=Get-Content …`：只校验 `=` 右侧
      const assign = rawPiece.match(/^\$[A-Za-z_][A-Za-z0-9_]*=(.*)$/)
      const token = assign ? assign[1] : rawPiece
      if (!token) continue
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) continue // URL
      if (isEscapeSequence(token)) continue
      const cls = classifyCommandToken(token)
      if (cls.kind === 'switch') continue
      const value = cls.value
      // 含变量展开的推不出落点：交给扫描层的 dynamic 分支，不在这里赌
      if (hasShellExpansion(value)) continue
      // 形如路径的按 cwd 展开；裸文件名也试一次（`.env` 就是这种）
      const candidate = value.startsWith('~')
        ? join(homedir(), value.slice(1))
        : isAbsolute(value)
          ? value
          : resolve(cwd, value)
      const hit = matchFileRule(candidate, 'write')
      if (hit && hit.verdict !== 'allow') out.add(candidate)
    }
  }
  return Array.from(out)
}

/**
 * 计算一次「动作」的风险画像 —— 审批卡的呈现依据。
 *
 * <p><b>为什么在这里而不是渲染层</b>：工作目录的解析、沙箱根的判定、命令串里的路径扫描
 * 全都依赖主进程的状态与真实 fs（`realpath`、`resolveRootForConversation`）。渲染层
 * 复刻一遍必然与执行侧算出不同结论，那比不算更糟。</p>
 *
 * <p><b>与执行侧同源</b>：这里复用的 `findEscapingCommandPaths` 正是 `handleRunCommand`
 * 执行前调用的同一个扫描器，cwd 的解析公式也一字不差 —— 卡上说的风险与执行时判的风险
 * 因此不会出现「卡片说安全、执行却拦下」的错位。</p>
 *
 * <p>只对 `run_command` 生效：其余工具的路径是单个字面参数，`authorize` 判一次就够，
 * 不存在命令串那种「一条命令多个目标」的情况，也就不存在重复询问。</p>
 */
/**
 * MCP 动作画像的**注入点**。
 *
 * <p>为什么用注入而不是直接 `import { mcpManager }`：McpManager 已经 import 了本文件
 * （拿会话根与只读路径校验），反向再 import 会成环。组合根（main/index.ts）两边都
 * 认识，由它把两者接起来 —— 与 `setTurnRootResolver` 同一个套路。</p>
 */
export type McpActionDescriber = (req: DescribeActionRequest) => Promise<ActionProfile | null>

let mcpActionDescriber: McpActionDescriber | null = null
/** 信任级别变化后，重新生成/回收「只读工具免问」规则。 */
let mcpTrustSyncer: (() => void) | null = null

export function setMcpActionDescriber(fn: McpActionDescriber | null): void {
  mcpActionDescriber = fn
}

export function setMcpTrustSyncer(fn: (() => void) | null): void {
  mcpTrustSyncer = fn
}

async function describeAction(req: DescribeActionRequest): Promise<DescribeActionResult> {
  const tool = typeof req?.tool === 'string' ? req.tool : ''
  if (!tool) return { ok: false, error: '缺少工具名' }

  // MCP 工具的画像由 McpManager 提供（只有它知道 server、注解与子工具 schema）。
  // 用注入而不是直接 import：McpManager 已经 import 了本文件，反向再 import 会成环。
  if (tool.startsWith('mcp')) {
    if (!mcpActionDescriber) return { ok: false, error: 'MCP 画像不可用（MCP 尚未初始化）' }
    if (typeof req.conversationId !== 'number') return { ok: false, error: '缺少会话上下文' }
    const profile = await mcpActionDescriber(req)
    if (!profile) return { ok: false, error: '未知的 MCP 工具' }
    issueActionProfile(profile, req.conversationId)
    return { ok: true, profile }
  }

  const fileSpec = FILE_ACTION_SPEC[tool]
  if (fileSpec) return describeFileAction(req, fileSpec)

  if (tool !== 'run_command') return { ok: false, error: '仅命令、文件与 MCP 工具提供动作画像' }

  const command = typeof req?.command === 'string' ? req.command : ''
  if (!command.trim()) return { ok: false, error: '命令为空' }

  const conversationId = req?.conversationId
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) {
    return { ok: false, error: '缺少会话上下文' }
  }

  const root = await resolveRootForConversation(conversationId)
  const rawCwd =
    req.cwd && req.cwd.trim() ? (isAbsolute(req.cwd) ? req.cwd : resolve(root, req.cwd)) : root

  const targets: ActionTarget[] = []
  const cwdCheck = await checkPathInScope(root, rawCwd, 'command')
  if (cwdCheck.error) {
    // 与 handleRunCommand 一致：cwd 本身越界时不再按越界 cwd 解析相对路径，
    // 否则同一次越界会被算成两条。
    targets.push({ path: rawCwd, reason: 'out-of-scope' })
  } else {
    const findings = await findEscapingCommandPaths(command, cwdCheck.safePath, root)
    for (const f of findings) targets.push({ path: f.target, reason: f.reason })
  }

  const irreversible = isIrreversibleCommand(command)
  const profile: ActionProfile = {
    kind: 'command',
    tool,
    verb: commandVerbOf(command),
    command,
    cwd: rawCwd,
    targets: dedupeActionTargets(targets),
    irreversible,
    // 命令的"改变环境"结论只取我们能证明的那一半：能证明不可逆就是 destructive，
    // 否则老实说 unknown（`dir` 大概率只读，但"大概率"不该写成"只读"）。
    effect: irreversible ? 'destructive' : 'unknown',
    basis: irreversible ? 'heuristic' : 'none',
    key: actionKeyOf(tool, command, rawCwd)
  }
  // 只登记主进程算出来的键：执行侧的 registerApproval 会校验它确实发放过。
  issueActionProfile(profile, conversationId)
  return { ok: true, profile }
}

async function handleDescribeAction(
  _event: Electron.IpcMainInvokeEvent,
  req: DescribeActionRequest
): Promise<DescribeActionResult> {
  try {
    return await describeAction(req)
  } catch (e) {
    // 画像只是呈现增强：算不出来就让卡面退回原文展示，绝不阻塞审批本身。
    return { ok: false, error: e instanceof Error ? e.message : '画像计算失败' }
  }
}

/**
 * 用户在审批卡上点「允许」后的登记。
 *
 * <p>键由 `sandbox:describe-action` 下发，执行侧按同一个键取回画像。
 * 登记失败不是错误 —— 只是这一次仍会按原有流程再确认一次。</p>
 */
function handleRegisterActionApproval(
  _event: Electron.IpcMainInvokeEvent,
  key: string,
  conversationId: number
): { ok: boolean } {
  return { ok: registerApproval(key, conversationId) }
}

/**
 * 把一张卡上列出的越界目标持久化为授权（「不再审核」的路径侧）。
 *
 * <p><b>为什么只收 key 不收路径数组</b>：这条通道会写持久授权，是**放宽**方向。
 * 若允许渲染层直接传一组路径，那就等于给了一条"任意目录永久放行"的后门。
 * 按 key 取回主进程自己算过、并且已经显示在卡上的那份画像，授予范围才有上限。</p>
 */
async function handleGrantActionTargets(
  _event: Electron.IpcMainInvokeEvent,
  key: string,
  conversationId: number
): Promise<{ ok: boolean; granted: number }> {
  if (typeof conversationId !== 'number') return { ok: false, granted: 0 }
  const profile = issuedProfileOf(key, conversationId)
  if (!profile || profile.targets.length === 0) return { ok: false, granted: 0 }

  const op = opKindOfTool(profile.tool)
  const byScope = new Map<string, SandboxOpKind[]>()
  for (const t of profile.targets) {
    const scope = await grantScopeOf(t.path)
    const kinds = byScope.get(scope) ?? []
    if (!kinds.includes(op)) kinds.push(op)
    byScope.set(scope, kinds)
  }
  for (const [scope, kinds] of Array.from(byScope.entries())) addGrant(scope, kinds)
  return { ok: true, granted: byScope.size }
}

/** 工具 → 越界授权的操作类型（决定这个目录以后放行哪一类操作）。 */
function opKindOfTool(tool: string): SandboxOpKind {
  if (tool === 'run_command') return 'command'
  if (tool === 'read_file' || tool === 'list_directory') return 'read'
  if (tool.startsWith('mcp')) return 'read'
  return 'write'
}

/**
 * 设置某台 MCP server 的信任级别。
 *
 * <p>开启方向过**原生**确认：信任意味着"我认为这台服务不会谎报自己只读"，
 * 那是安全结论，不能让渲染层替用户下。关闭方向（收回信任）不需要确认 —— 收紧无害。</p>
 */
async function handleSetMcpTrust(
  event: Electron.IpcMainInvokeEvent,
  server: string,
  trusted: boolean
): Promise<{ ok: boolean; changed?: boolean; status: ReturnType<typeof getPolicyStatus> }> {
  if (typeof server !== 'string' || !server.trim()) {
    return { ok: false, status: getPolicyStatus() }
  }
  if (trusted) {
    const approved = await confirmElevation(
      event,
      `将信任 MCP 服务「${server}」。\n\n` +
        `信任后，该服务自己声明的「只读」工具将不再逐次询问 —— 我们会采信它的注解。\n` +
        `只在你确认过该服务来源、并接受"它可能谎报只读"这一风险时才开启。`
    )
    if (!approved) return { ok: false, status: getPolicyStatus() }
  }
  const changed = setMcpServerTrusted(server, trusted)
  // 规则跟着信任走：信任 → 为只读工具生成免问规则；取消信任 → 精确回收我们生成的那些。
  if (changed) mcpTrustSyncer?.()
  return { ok: true, changed, status: getPolicyStatus() }
}

async function handleRunCommand(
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
function execGit(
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
function isInsideRoot(absPath: string, root: string): boolean {
  const a = absPath.toLowerCase()
  const b = resolve(root).toLowerCase()
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}

/**
 * 命令执行前抓一次工作区基线：仓库内此刻已存在的脏路径集合。
 *
 * 返回 null 表示「不在 git 仓库内 / git 不可用」——调用方据此整轮不做 git 捕获。
 * 这份基线是「只统计本轮」的前提：没有它，用户仓库里本来就有的未提交与未跟踪文件
 * 会被 `git status` 一并返回，全被算成本轮产出。
 */
async function readGitBaselinePaths(cwd: string | undefined): Promise<Set<string> | null> {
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
async function captureGitChanges(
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

// ---------------------------------------------------------------------------
// Handler: tool:list-directory
// ---------------------------------------------------------------------------

interface DirectoryEntry {
  name: string
  isDirectory: boolean
  size: number
  modifiedTime: string
}

async function handleListDirectory(
  event: Electron.IpcMainInvokeEvent,
  dirPath: string,
  conversationId?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(dirPath, 'dirPath')
    if (err) throw new Error(err)

    const root = await resolveRootForConversation(conversationId)
    const absPath = resolveInProject(root, dirPath)
    const [safePath] = await authorize(
      root,
      [{ target: absPath, kind: 'read' }],
      BrowserWindow.fromWebContents(event.sender),
      preApprovalOf('list_directory', dirPath, conversationId)
    )

    const entries = await readdir(safePath, { withFileTypes: true })

    const results: DirectoryEntry[] = await Promise.all(
      entries.map(async (entry): Promise<DirectoryEntry> => {
        try {
          const fullPath = join(safePath, entry.name)
          const stats = await stat(fullPath)
          return {
            name: entry.name,
            isDirectory: stats.isDirectory(),
            size: stats.size,
            modifiedTime: stats.mtime.toISOString()
          }
        } catch {
          // If stat fails for a particular entry, still include it with
          // zeroed-out metadata so the listing isn't entirely lost.
          return {
            name: entry.name,
            isDirectory: entry.isDirectory(),
            size: 0,
            modifiedTime: new Date(0).toISOString()
          }
        }
      })
    )

    return JSON.stringify(results)
  })
}

// ---------------------------------------------------------------------------
// Handler: tracking:begin-turn
// **开始新一轮**：把后续写入绑定到该轮的用户消息 id。
//
// <p>归属只认消息 id，不再靠「发消息前自增的轮号」：那个轮号会因为发送失败、
// 切会话、渲染层按页重算而整体漂移，卡片就挂错轮（或干脆不显示）。</p>
// ---------------------------------------------------------------------------

async function handleBeginFileTurn(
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
async function handleResetFileChanges(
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
async function handlePruneFileChanges(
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
async function handleDropFileTracking(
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
function applyGitTurnChanges(event: TurnCommitEvent): void {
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
function reconcileRecordsWithDisk(recs: Map<string, FileChangeRecord>): number {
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
async function handleFinalizeFileTurn(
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
 * 在会话工作目录里按**文件名**搜索（右栏搜索框）。
 *
 * <p>只返回相对路径，不读正文：列出文件名比读内容敏感度低一档，正文由点击后的
 * read_file 走既有授权。遍历本身有硬上限（条目数 / 深度 / 结果数），避免在大仓库里
 * 把主进程卡住；常见目录（node_modules、.git、dist…）直接跳过。</p>
 *
 * <p>准入用 {@link authorizeReadPathForConversation}：它在范围内静默放行、越界只在
 * 「完全访问」下放行，**不会弹确认框** —— 搜索是键入即触发的高频动作，弹框等于不可用。</p>
 */
async function handleSearchFiles(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number,
  query: string
): Promise<{ ok: boolean; files?: string[]; error?: string }> {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (!q) return { ok: true, files: [] }
  const auth = await authorizeReadPathForConversation(conversationId, '.')
  if (!auth.ok) return { ok: false, error: auth.error }
  const root = auth.root

  const files: string[] = []
  let visited = 0
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (stack.length > 0 && visited < SEARCH_MAX_ENTRIES && files.length < SEARCH_MAX_RESULTS) {
    const current = stack.pop()!
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true, encoding: 'utf8' as const })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (++visited > SEARCH_MAX_ENTRIES) break
      const name = entry.name
      if (entry.isDirectory()) {
        if (current.depth + 1 > SEARCH_MAX_DEPTH) continue
        if (name.startsWith('.') || SEARCH_IGNORE_DIRS.has(name.toLowerCase())) continue
        stack.push({ dir: join(current.dir, name), depth: current.depth + 1 })
        continue
      }
      const rel = relative(root, join(current.dir, name))
      if (!rel.toLowerCase().includes(q)) continue
      files.push(rel)
      if (files.length >= SEARCH_MAX_RESULTS) break
    }
  }

  // 排序：文件名以关键词开头的优先，其次关键词在文件名中间，最后才是只在目录名里命中；
  // 同档次按路径长度升序 —— 越短越可能是用户要找的那个。
  const rank = (p: string): number => {
    const base = p.split(/[\\/]/).pop()?.toLowerCase() ?? ''
    if (base.startsWith(q)) return 0
    if (base.includes(q)) return 1
    return 2
  }
  files.sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b))
  return { ok: true, files }
}

/**
 * 把某一轮的记录表转成对外结构。
 *
 * `withContent=false` 时只回元数据（路径 + 行数 + 性质）：by-turn 列表要给每一轮
 * 都生成一份，若带全文，会话轮数越多每次刷新传输量越大（旧实现是 O(N²) 的 IPC 全量重传）。
 * 正文在用户点开某轮 diff 时走 `tracking:get-turn-detail` 单独取。
 */
function buildSummary(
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

async function handleGetFileChanges(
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
async function handleGetFileChangesByTurn(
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
async function handleGetFileTurnDetail(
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

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * 解析某会话的沙箱根（对外暴露）。技能处理器据此定位会话所属项目，
 * 复用同一份 userSelectedRoot / sessionRoots 状态，避免出现第二套根解析。
 */
export async function resolveProjectRootForConversation(
  conversationId?: number
): Promise<string> {
  return resolveRootForConversation(conversationId)
}

/**
 * 只读路径授权结果：放行时携带「已规范化、已解析符号链接」的绝对路径。
 *
 * <p>放行时必须把这份路径交给调用方去执行，而不是只回一个「可以」——
 * 「被检查的路径」与「实际使用的路径」必须是同一个值。</p>
 */
export type ReadPathAuthorization =
  | { ok: true; resolvedPath: string; root: string }
  | { ok: false; error: string }

/**
 * 供 MCP 只读工具复用：按会话解析沙箱根，并校验目标路径是否可读。
 *
 * <p>语义与文件工具保持一致：readonly/standard 档越界即拒绝；full 档放行。
 * （这里不做越界交互确认——只读误判成本低，且每次检索都弹窗会淹没用户。）</p>
 */
export async function authorizeReadPathForConversation(
  conversationId: number | undefined,
  target: string
): Promise<ReadPathAuthorization> {
  let root: string
  try {
    root = await resolveRootForConversation(conversationId)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  const absPath = resolveInProject(root, target)
  const res = await checkPathInScope(root, absPath, 'read')
  // 越界只读是否放行只看「用户是否选择了完全访问」这一条旧语义，
  // 不跟审批强度走：MCP 只读检索每次弹框会把用户淹没。
  if (res.error === null || getLegacyPermission() === 'full') {
    // 一并带出本次用的会话根：MCP 只读直出工具要把同一份根通过 Roots 协议推给
    // server（否则 server 侧按它自己的根判定，会拒绝我们已放行的路径）。
    return { ok: true, resolvedPath: res.safePath, root }
  }
  return { ok: false, error: res.error }
}

/** 一次纯分类结果：只回答问题，不弹框、不落授权。 */
export interface PathClassification {
  inScope: boolean
  root: string
  /** 按会话根展开后的路径（未做 realpath）—— `authorize` 判越界时用的就是这个。 */
  absPath: string
  /** realpath 之后的路径（MCP 会把它交给 server，必须与 server 侧口径一致）。 */
  resolvedPath: string
  reason: string | null
}

/**
 * 把路径按会话根分类 —— **纯查询**，不确认、不写授权。
 *
 * <p>与 {@link authorizeReadPathForConversation} 的区别：那个是"能不能读"的准入
 * （越界会走确认），这个是"在不在里面"的事实。审批卡的画像只要事实：越界本身不是
 * 错误，用户有权知道"它会动到外面的文件"再决定。</p>
 */
export async function classifyPathForConversation(
  conversationId: number | undefined,
  target: string
): Promise<PathClassification | null> {
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) return null
  let root: string
  try {
    root = await resolveRootForConversation(conversationId)
  } catch {
    return null
  }
  const absPath = resolveInProject(root, target)
  const res = await checkPathInScope(root, absPath, 'read')
  return {
    inScope: res.error === null,
    root,
    absPath,
    resolvedPath: res.safePath,
    reason: res.error
  }
}

/**
 * MCP 子进程的起始目录（沙箱基目录）：用户手选根优先，否则默认工作目录根。
 * 与文件沙箱同源，避免子进程从 Electron 进程 cwd 解析相对路径而落到项目之外。
 */
export function sandboxBaseDir(): string {
  const dir = userSelectedRoot ?? defaultWorkspaceRoot()
  // 子进程 cwd 必须真实存在，否则 spawn 直接 ENOENT（首启 / 未选文件夹时该目录还没被建）。
  // 与 resolveRootForConversation 一样按需递归创建，保证「返回的路径一定可用」。
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 无法创建时保持原路径，交由 spawn 报错并让上层降级 */
  }
  return dir
}

/**
 * Register all file-system and command IPC handlers on ipcMain.
 * Must be called during app.whenReady(), before the BrowserWindow is created.
 */
export function registerFileHandlers(): void {
  // 启动先扫一遍上次会话遗留的任务日志（崩溃/断电残留），只删超过 24 小时的。
  pruneStaleTaskLogs()
  ipcMain.handle(IPC_CHANNELS.SEARCH_FILES, handleSearchFiles)
  ipcMain.handle(IPC_CHANNELS.READ_FILE, handleReadFile)
  ipcMain.handle(IPC_CHANNELS.WRITE_FILE, handleWriteFile)
  ipcMain.handle(IPC_CHANNELS.EDIT_FILE, handleEditFile)
  ipcMain.handle(IPC_CHANNELS.RUN_COMMAND, handleRunCommand)
  // 审批统一化：卡面在渲染前取画像（命令 + 目标路径 + 不可逆性），
  // 点「允许」时登记，执行侧据此不再对同一动作二次询问。
  ipcMain.handle(IPC_CHANNELS.DESCRIBE_ACTION, handleDescribeAction)
  ipcMain.handle(IPC_CHANNELS.REGISTER_ACTION_APPROVAL, handleRegisterActionApproval)
  ipcMain.handle(IPC_CHANNELS.SET_MCP_TRUST, handleSetMcpTrust)
  ipcMain.handle(IPC_CHANNELS.GRANT_ACTION_TARGETS, handleGrantActionTargets)
  // 「我的授权」：一份平铺的决策表 + 统一撤销。返回撤销后的快照，省掉一次往返。
  // 信任名单与决策表一起返回：面板要在一处说清"哪些免问、凭什么免问"。
  ipcMain.handle(IPC_CHANNELS.LIST_DECISIONS, () => ({
    decisions: listDecisions(),
    trustedMcpServers: getPolicyStatus().trustedMcpServers
  }))
  ipcMain.handle(IPC_CHANNELS.REMOVE_DECISION, (_event, id: string) => ({
    ok: removeDecision(id),
    decisions: listDecisions(),
    trustedMcpServers: getPolicyStatus().trustedMcpServers
  }))
  ipcMain.handle(IPC_CHANNELS.GET_TASK_OUTPUT, handleGetTaskOutput)
  ipcMain.handle(IPC_CHANNELS.KILL_TASK, handleKillTask)
  // 运行时探测：同步纯 fs（5–15ms），不需要异步也不用超时。返回 probe 供设置页展示，
  // envBlock 供渲染层随消息上行。
  // force=true 时先失效缓存再探测：设置页「重新检测」按钮要用，
  // 否则用户刚装完 Python 点检测，看到的还是 5 分钟内的旧快照。
  ipcMain.handle(IPC_CHANNELS.RUNTIME_PROBE, (_event, force?: boolean) => {
    if (force) {
      invalidateProbe()
      invalidateEnvBlock()
    }
    const block = getEnvBlock()
    return {
      probe: probeAll(),
      envBlock: block.text,
      envHash: block.hash,
      rootPath: runtimesRoot()
    }
  })

  // 运行时偏好：自定义解释器路径 + 私有运行时存储位置
  ipcMain.handle(IPC_CHANNELS.RUNTIME_GET_PREFS, () => {
    const p = loadRuntimePrefs()
    return {
      rootDir: p.rootDir,
      overrides: p.overrides,
      // 默认根目录只读展示：让用户知道"恢复默认"会回到哪里
      defaultRootDir: defaultRuntimesRoot()
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.RUNTIME_SET_PREFS,
    (
      _event,
      patch: { rootDir?: string | null; overrides?: Record<string, string | null> }
    ) => {
      const next = updateRuntimePrefs(patch ?? {})
      // 三处缓存都要失效，缺一个就会出现"改了路径但行为没变"
      invalidateRuntimesRoot()
      invalidateProbe()
      invalidateEnvBlock()
      return { rootDir: next.rootDir, overrides: next.overrides, defaultRootDir: defaultRuntimesRoot() }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.RUNTIME_PICK_PATH,
    async (event, kind: 'exe' | 'dir', title?: string) => {
      const window = BrowserWindow.fromWebContents(event.sender)
      const result = await dialog.showOpenDialog(window ?? undefined!, {
        title: title ?? (kind === 'dir' ? '选择存储位置' : '选择可执行文件'),
        properties: kind === 'dir' ? ['openDirectory', 'createDirectory'] : ['openFile'],
        filters:
          kind === 'exe'
            ? process.platform === 'win32'
              ? [{ name: '可执行文件', extensions: ['exe', 'cmd', 'bat'] }, { name: '全部文件', extensions: ['*'] }]
              : [{ name: '全部文件', extensions: ['*'] }]
            : undefined
      })
      if (result.canceled || result.filePaths.length === 0) return { canceled: true, path: null }
      return { canceled: false, path: result.filePaths[0] }
    }
  )

  // 让用户在文件管理器里看到实际装在哪（比任何文字描述都可信）
  ipcMain.handle(IPC_CHANNELS.RUNTIME_OPEN_DIR, async () => {
    ensureRuntimesRoot()
    const err = await shell.openPath(runtimesRoot())
    return { ok: err === '', message: err }
  })

  // 安装进行中的回合：一个 webContents 同时只允许一个安装，避免两个 uv 进程互踩。
  const activeInstalls = new Map<number, AbortController>()

  ipcMain.handle(IPC_CHANNELS.RUNTIME_INSTALL, async (event) => {
    const id = event.sender.id
    if (activeInstalls.has(id)) {
      return { ok: false, code: 'LOCK_TIMEOUT', message: '安装已在进行中' }
    }
    const controller = new AbortController()
    activeInstalls.set(id, controller)
    try {
      return await installPython({
        signal: controller.signal,
        onProgress: (p) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.RUNTIME_INSTALL_PROGRESS, p)
          }
        }
      })
    } finally {
      activeInstalls.delete(id)
    }
  })

  ipcMain.handle(IPC_CHANNELS.RUNTIME_CANCEL_INSTALL, (event) => {
    activeInstalls.get(event.sender.id)?.abort()
    return { ok: true }
  })
  ipcMain.handle(IPC_CHANNELS.LIST_DIRECTORY, handleListDirectory)
  ipcMain.handle(IPC_CHANNELS.GET_FILE_CHANGES, handleGetFileChanges)
  ipcMain.handle(IPC_CHANNELS.GET_FILE_CHANGES_BY_TURN, handleGetFileChangesByTurn)
  ipcMain.handle(IPC_CHANNELS.GET_FILE_TURN_DETAIL, handleGetFileTurnDetail)
  ipcMain.handle(IPC_CHANNELS.BEGIN_FILE_TURN, handleBeginFileTurn)
  ipcMain.handle(IPC_CHANNELS.RESET_FILE_CHANGES, handleResetFileChanges)
  ipcMain.handle(IPC_CHANNELS.PRUNE_FILE_CHANGES, handlePruneFileChanges)
  ipcMain.handle(IPC_CHANNELS.FINALIZE_FILE_TURN, handleFinalizeFileTurn)
  ipcMain.handle(IPC_CHANNELS.DROP_FILE_TRACKING, handleDropFileTracking)
  ipcMain.handle(IPC_CHANNELS.SELECT_FOLDER, handleSelectFolder)
  ipcMain.handle(IPC_CHANNELS.SELECT_FILES, handleSelectFiles)
  ipcMain.handle(IPC_CHANNELS.SET_PROJECT, handleSetProject)
  ipcMain.handle(IPC_CHANNELS.SET_PERMISSION, handleSetPermission)

  // 查询当前档位（权威值）：启动时渲染层用它对齐 UI，避免把已确认过的 full
  // 档位再推一遍、重复弹原生确认框。
  ipcMain.handle(IPC_CHANNELS.GET_PERMISSION, () => ({
    permission: getLegacyPermission()
  }))

  // 沙箱设置：确认框等待时长。旧通道保留（输入框等仍在用），实现已切到 policy。
  ipcMain.handle(IPC_CHANNELS.GET_SANDBOX_SETTINGS, () => {
    const s = getPolicyStatus()
    return {
      confirmTimeoutSec: s.confirmTimeoutSec,
      minConfirmTimeoutSec: s.minConfirmTimeoutSec,
      maxConfirmTimeoutSec: s.maxConfirmTimeoutSec
    }
  })
  ipcMain.handle(
    IPC_CHANNELS.SET_SANDBOX_SETTINGS,
    (_event, patch: unknown): { confirmTimeoutSec: number } => {
      let next = getConfirmTimeoutSec()
      if (typeof patch === 'object' && patch !== null) {
        const p = patch as { confirmTimeoutSec?: unknown }
        if (p.confirmTimeoutSec !== undefined) {
          next = setPolicyConfirmTimeout(p.confirmTimeoutSec)
        }
      }
      return { confirmTimeoutSec: next }
    }
  )

  // ── 权限中心 ────────────────────────────────────────────────────────────
  // 一次拿全：设置页不该发三个 IPC 再自己拼，那样必然出现「档位已变、授权清单还是旧的」。
  // 注意这里**不含后端审批超时**：那个值来自服务端配置，前端走 /api/agent/policy 拿。
  ipcMain.handle(IPC_CHANNELS.GET_SANDBOX_STATUS, () => getPolicyStatus())

  ipcMain.handle(
    IPC_CHANNELS.REVOKE_GRANT,
    (_event, root: unknown, kinds: unknown): { grants: ReturnType<typeof listGrants> } => {
      if (typeof root !== 'string' || !root.trim()) return { grants: listGrants() }
      const clean = Array.isArray(kinds)
        ? kinds.filter(
            (k): k is SandboxOpKind => k === 'read' || k === 'write' || k === 'command'
          )
        : undefined
      return { grants: revokeGrant(root, clean) }
    }
  )

  ipcMain.handle(IPC_CHANNELS.REVOKE_ALL_GRANTS, () => ({ grants: revokeAllGrants() }))

  // ── 两维模型与自动批准规则 ──────────────────────────────────────────────
  // 这两组通道都可能「放宽」权限，因此各自过 confirmElevation（原生确认）。
  ipcMain.handle(IPC_CHANNELS.SET_SANDBOX_MODE, async (event, patch: unknown) => {
    const p = (typeof patch === 'object' && patch !== null ? patch : {}) as {
      fileAccess?: unknown
      approvalPolicy?: unknown
    }
    const next: { fileAccess?: FileAccess; approvalPolicy?: ApprovalPolicy } = {}
    if (p.fileAccess === 'readonly' || p.fileAccess === 'write') next.fileAccess = p.fileAccess
    if (
      p.approvalPolicy === 'strict' ||
      p.approvalPolicy === 'danger-only' ||
      p.approvalPolicy === 'never'
    ) {
      next.approvalPolicy = p.approvalPolicy
    }
    if (next.fileAccess === undefined && next.approvalPolicy === undefined) {
      return { ok: false, status: getPolicyStatus() }
    }

    const wideningAccess = next.fileAccess === 'write' && getFileAccess() === 'readonly'
    const wideningApproval =
      next.approvalPolicy === 'never' && getApprovalPolicy() !== 'never'
    if (wideningAccess || wideningApproval) {
      const ok = await confirmElevation(
        event,
        wideningDetail(
          wideningAccess,
          wideningApproval,
          next.approvalPolicy ?? getApprovalPolicy()
        )
      )
      if (!ok) return { ok: false, status: getPolicyStatus() }
    }

    const before = getLegacyPermission()
    const status = setMode(next)
    if (before !== status.permission) clearSessionDecisions()
    return { ok: true, status }
  })

  ipcMain.handle(
    IPC_CHANNELS.UPSERT_RULE,
    async (
      event,
      rule: unknown
    ): Promise<{ ok: boolean; rules: ApprovalRule[]; reason?: 'rejected' | 'cancelled' }> => {
      const r = (typeof rule === 'object' && rule !== null ? rule : {}) as {
        tool?: unknown
        action?: unknown
        commandPrefix?: unknown
      }
      if (typeof r.tool !== 'string' || !r.tool.trim()) {
        return { ok: false, reason: 'rejected', rules: listRules() }
      }
      if (r.action !== 'allow' && r.action !== 'deny') {
        return { ok: false, reason: 'rejected', rules: listRules() }
      }
      const tool = r.tool.trim()
      // 与 policy / 后端的限制保持一致，在**弹确认框之前**就拒掉：
      // 让用户先点一次系统确认、再告诉他「这条规则不生效」是最差的顺序。
      if (tool.length > MAX_RULE_TOOL_LEN) {
        return { ok: false, reason: 'rejected', rules: listRules() }
      }

      // 命令前缀：run_command 的"不再审核"必须收窄到首词。
      // 非法/破坏性首词在这里就拒（避免先弹系统确认再说不生效）；
      // 合法前缀会让下面的免疫检查放行——它只放开一个首词，不是工具级放开。
      const rawPrefix = typeof r.commandPrefix === 'string' ? r.commandPrefix.trim() : ''
      const commandPrefix =
        rawPrefix && isSafeCommandVerb(rawPrefix) ? rawPrefix : undefined
      if (
        r.action === 'allow' &&
        !commandPrefix &&
        (tool === '*' || RULE_IMMUNE_TOOLS.includes(tool))
      ) {
        return { ok: false, reason: 'rejected', rules: listRules() }
      }

      // allow 会跳过审批，必须过原生确认；deny 是收紧，直接落。
      if (r.action === 'allow') {
        const scope = commandPrefix ? `（仅 ${commandPrefix} 开头的命令）` : ''
        const ok = await confirmElevation(
          event,
          `· 以后调用 ${tool} ${scope}时不再逐次请求审批\n\n` +
            `这条规则只减少打扰，不会扩大 AI 能访问的路径范围。`
        )
        if (!ok) return { ok: false, reason: 'cancelled', rules: listRules() }
      }
      return {
        ok: true,
        rules: upsertRule({
          tool,
          action: r.action,
          ...(commandPrefix ? { commandPrefix } : {})
        })
      }
    }
  )

  ipcMain.handle(IPC_CHANNELS.REMOVE_RULE, (_event, tool: unknown, commandPrefix: unknown) => {
    if (typeof tool !== 'string') return { rules: listRules() }
    // 前缀规则的删除必须带上前缀：同一工具可以有多条（dir 与 git 并存）
    const prefix = typeof commandPrefix === 'string' ? commandPrefix : undefined
    return { rules: removeRule(tool, prefix) }
  })

  ipcMain.handle(IPC_CHANNELS.CLEAR_RULES, () => ({ rules: clearRules() }))

  // 渲染层回传确认结果（app 内确认框）。
  registerSandboxConfirmIpc()

  // 启动自恢复档位/超时/授权（在窗口创建前，渲染层首次查询即得权威值）。
  loadSandboxPolicy()
  // 按轮的文件快照 IPC（只在本机读写，不上传）
  registerFileTurnSnapshotHandlers()
  // 轮末把「git 看得见、追踪看不见」的改动（命令行 / MCP / 删除）补进本轮记录
  setTurnCommitListener(applyGitTurnChanges)
  // 快照的根以主进程为准：命令跑在哪个目录只有主进程知道（渲染层未手选项目时只有会话根），
  // 根为空会让快照被静默跳过，命令行改动就永远进不了卡片。
  setTurnRootResolver(
    (conversationId) => sessionRoots.get(conversationId) ?? userSelectedRoot ?? null
  )
  ipcMain.handle(IPC_CHANNELS.SET_SESSION_WORKSPACE, handleSetSessionWorkspace)
  ipcMain.handle(IPC_CHANNELS.GET_AUTO_WORKSPACE, handleGetAutoWorkspace)

  // 取消链路：用户「停止任务」时由渲染层调用，杀掉该会话全部在跑命令。
  // 返回击杀数量：0 表示没有在跑的命令（回合可能卡在 LLM 流或审批上），
  // 调用方据此提示「已取消」还是「没有可取消的执行」。
  ipcMain.handle(IPC_CHANNELS.CANCEL_RUNNING_COMMANDS, (_event, conversationId: unknown) => {
    if (typeof conversationId !== 'number') return { killed: 0 }
    return { killed: killRunningCommandsForConversation(conversationId) }
  })
}
