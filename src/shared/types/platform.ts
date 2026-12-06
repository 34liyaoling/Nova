/**
 * 平台能力 —— MCP、Electron IPC 桥、运行时探测与安装。
 *
 * <p>从 `shared/types.ts` 按域切出：这些类型要么描述「本机有什么」，
 * 要么描述「渲染层怎么跟主进程说话」，都不属于业务实体。</p>
 */

import type { ToolResultImage } from './plugin'

// ==================== MCP（Model Context Protocol） ====================
//
// 前端 Electron 主进程作为 MCP 客户端，连接本地 MCP server（如 windows-mcp）。
// 工具名统一前缀化：mcp__<server>__<tool>，便于与内置/前端工具区分并做白名单前缀匹配。

/** MCP 客户端发现的一个工具（名字已前缀化）。 */
export interface McpToolInfo {
  name: string
  description?: string
  /** 工具的 JSON Schema，可直接作为 OpenAI function.parameters 使用。 */
  parameters?: Record<string, unknown>
}

/** MCP 客户端运行状态（供诊断/设置展示）。 */
export interface McpStatusInfo {
  status: 'stopped' | 'starting' | 'ready' | 'error'
  servers: string[]
  toolCount: number
}

/** MCP 工具调用结果。 */
export interface McpCallResult {
  success: boolean
  data?: string
  error?: string
}

// ==================== Electron IPC Types ====================

export interface ToolExecutionContext {
  toolName: string
  arguments: Record<string, unknown>
  projectPath?: string
}

export interface ToolExecutionResult {
  success: boolean
  data?: string
  error?: string
  durationMs?: number
  /**
   * 交互型工具的特殊收尾：结果**不提交**给后端。
   *
   * <p>目前只有 `ask_user` 用：后端等待窗口到点后已自行按超时继续（并推了
   * `agent_ask_expired`），前端此时再补一条迟到结果只会撞「没有等待中的流上下文」。</p>
   */
  expired?: boolean
  /** 工具读到的图片（read_file 读 png/jpg/webp 时）：随结果回传后端，由模型直接查看。 */
  images?: ToolResultImage[]
}

// ==================== 运行时探测 ====================

/**
 * 运行时状态。
 *
 * <p>`managed` = Nova 私有安装；`system` = 用户自己装的；`electron` = Electron 自带（无 npm）；</p>
 * <p>`broken` = 指针指向残缺目录（要报 broken 而不是 missing，否则用户会反复"重装也没用"）。</p>
 */
/**
 * `custom` = 用户在「环境配置」里显式指定的可执行文件。
 *
 * <p>优先级最高：用户明确选了某个解释器，再让他看到"装完不生效"是最糟的体验。
 * 但只在文件确实存在时才成立，路径失效会自动回落到自动探测。</p>
 */
export type RuntimeStatus = 'custom' | 'system' | 'managed' | 'electron' | 'missing' | 'broken'

/**
 * 不能被 allow 规则放宽的工具。
 *
 * <p>它们能在本地执行任意操作，放宽只能走「工具审批」档位（主进程原生确认），
 * 不能靠一条随请求上行的规则 —— 否则客户端自报的规则就成了绕过确认的侧门。
 * 客户端 UI、主进程 policy.ts、后端 `RULE_IMMUNE_TOOLS` 三处必须一致。
 * 例外：`run_command` 允许携带 `commandPrefix` 的**前缀级** allow ——
 * 那是"允许 dir 这类命令"而不是"允许执行任何命令"，颗粒度收窄到首词。</p>
 */
export const RULE_IMMUNE_TOOLS: readonly string[] = ['run_command', 'delete_file']

/** 命令前缀规则的破坏性动词黑名单：这些首词不允许"不再审核"。 */
export const DESTRUCTIVE_COMMAND_VERBS: readonly string[] = [
  'del', 'erase', 'rd', 'rmdir', 'rm', 'remove-item', 'ri',
  'format', 'diskpart', 'shutdown', 'reg', 'regedit', 'bcdedit',
  'dd', 'mkfs', 'truncate', 'sudo', 'taskkill'
]

/** 首词必须同时满足「安全字符」与「不在黑名单」。 */
export function isSafeCommandVerb(verb: string): boolean {
  return /^[a-zA-Z0-9._-]{1,32}$/.test(verb) && !DESTRUCTIVE_COMMAND_VERBS.includes(verb.toLowerCase())
}

export interface RuntimeInfo {
  status: RuntimeStatus
  version: string | null
  path: string | null
  source: 'system' | 'nova' | 'electron' | 'user' | null
  /** 给模型看的一句话补充（如"仅脚本，无 npm"）。 */
  note?: string
}

/** 一次环境探测的快照。probedAt 只用于缓存判定，不得写入上下文。 */
export interface ProbeResult {
  os: { platform: string; release: string; arch: string; label: string }
  shell: { default: string; powershell: string | null }
  runtimes: {
    python: RuntimeInfo
    node: RuntimeInfo
    java: RuntimeInfo
    git: RuntimeInfo
  }
  probedAt: number
}

/** `runtime:probe` 的返回：探测快照 + 可直接上行的环境事实块。 */
export interface RuntimeProbeResult {
  probe: ProbeResult
  /** 环境事实块正文（追加到末条用户消息尾部的那段）。 */
  envBlock: string
  /** 正文的短哈希：内容不变时可复用，避免格式抖动。 */
  envHash: string
  /** 运行时根目录（设置页展示与「打开目录」用）。 */
  rootPath: string
}

// ==================== 运行时安装 ====================

export type RuntimeInstallPhase =
  | 'preparing'
  | 'downloading'
  | 'verifying'
  | 'activating'
  | 'done'

/** 失败码：UI 文案的唯一来源，见设计文档 §11。 */
export type RuntimeInstallErrorCode =
  | 'UV_NOT_FOUND'
  | 'DISK_FULL'
  | 'DOWNLOAD_FAILED'
  | 'INSTALL_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'LOCK_TIMEOUT'

export interface RuntimeInstallProgress {
  phase: RuntimeInstallPhase
  message: string
}

export type ConfigurableRuntime = 'python' | 'node' | 'java' | 'git'

/** 运行时偏好（设置页读写）。 */
export interface RuntimePrefsView {
  /** 用户自定义的私有运行时根目录；null 表示用默认值。 */
  rootDir: string | null
  /** 每个运行时显式指定的可执行文件；缺省表示交给自动探测。 */
  overrides: Partial<Record<ConfigurableRuntime, string>>
  /** 平台默认根目录（展示"恢复默认"的去向）。 */
  defaultRootDir: string
}

export type RuntimeInstallResult =
  | { ok: true; version: string; pythonPath: string }
  | { ok: false; code: RuntimeInstallErrorCode; message: string }
