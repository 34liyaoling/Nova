/**
 * MCP 账号配置：类型 + 读写 + 默认值 + 重建自愈策略。
 *
 * <p>从 `McpManager.ts` 拆出。这部分只碰文件与纯函数，与连接生命周期无关：
 * 混在管理器里时，任何涉及它的小改动都要连带读懂 spawn/限流/dispatch。</p>
 *
 * <p>配置落点与迁移顺序见 {@link loadTenantConfig}：旧账号配置 → 旧整机配置 → 默认，
 * 原文件一律保留作回滚窗口。</p>
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { legacyMcpConfigPath, legacyPluginConfigFile, pluginConfigFile } from '../paths/novaPaths'
import type { TenantContext } from '../paths/novaPathRules'


/** 配置里声明的单个 server。 */
export interface McpServerConfig {
  /** 可执行文件（如 uvx / npx / 绝对路径）。 */
  command: string
  args?: string[]
  /**
   * 追加给子进程的环境变量（与父进程环境合并，同名覆盖）。
   *
   * <p>需要凭据的 MCP 插件靠这条通道注入：
   * 以前 spawn 只继承 Electron 进程环境，用户无法为自己的插件填密钥。</p>
   */
  env?: Record<string, string>
  /** 是否启用；缺省 true。 */
  enabled?: boolean
  /** 子工具允许名单（支持尾部 * 通配）；为空/缺省 = 全部允许。 */
  allowTools?: string[]
  /** 子工具拒绝名单（支持尾部 * 通配）；优先级高于 allowTools。 */
  denyTools?: string[]
  /**
   * 只读子工具名单（支持尾部 * 通配）。名单内的子工具**原生暴露**为
   * `mcp_ro__<server>__<tool>`（免审批、带完整 schema），而不是藏在 describe/call 后面——
   * 只有让它"一眼可见"，模型才会用（否则会继续用 run_command 拼 findstr 硬凑）。
   */
  readOnlyTools?: string[]
  /**
   * 允许「无路径类参数」的只读工具也直出。
   *
   * <p>默认 false（fail-closed）：免审批的前提是「只读 **且** 可施加沙箱根约束」，
   * 文件系统类的 server 必须声明路径参数才能直出。非文件系统类（邮件 / 日历等）
   * 根本不碰本地路径，根约束无从谈起，需要在这里显式开门；开门后仍受
   * {@link readOnlyTools} 名单与写类名字护栏约束。</p>
   */
  exposeReadOnlyWithoutPath?: boolean
  /**
   * 每分钟最大调用次数，防循环 / 盗刷；缺省 30。
   * **跨会话、按 server 的全局额度**（第二层）；单个会话还有更严的会话级额度（见常量）。
   */
  maxCallsPerMinute?: number
  /**
   * 单次工具调用硬超时（毫秒），缺省 25000（必须短于后端 30s 的工具等待窗口）。
   * 截图、浏览器自动化这类本身耗时长的服务可调大，但不要超过后端等待窗口。
   */
  callTimeoutMs?: number
  /**
   * 启动握手的超时（毫秒），缺省按命令形态分级：本地 `node`/绝对路径 15s，
   * `npx`/`uvx` 这类首次要装依赖的启动器 60s。
   *
   * <p>以前是统一 120s：一个起不来的 npx server 会把整个重载拖满两分钟，
   * 而市场装/卸插件恰好要触发重载 —— 用户看到的「卸载转圈四五分钟」就是这么来的。</p>
   */
  initTimeoutMs?: number
  /**
   * 同一 server 的并发调用上限，缺省 2。会拉起浏览器的服务（截图类）建议配 1：
   * 并发只会让进程堆积更快，且超时后要整棵进程树一起回收。
   */
  maxConcurrent?: number
  /**
   * 是否经 shell 启动。缺省按命令形态推断（见 needsShell）：
   * Windows 上 `npx` 这类 `.cmd` 批处理必须走 shell，`uvx` 这类 `.exe` 不需要。
   */
  shell?: boolean
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>
}

/**
 * 读取账号配置。
 *
 * <p>文件不存在时按「旧账号配置（P0 位置）→ 旧整机配置 → 默认」顺序继承并落盘；
 * 原文件一律保留，作为回滚窗口（P2 迁移完成前不回删）。</p>
 */
export function loadTenantConfig(t: TenantContext): McpConfig {
  const file = pluginConfigFile(t)
  try {
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true })
      const legacyTenant = legacyPluginConfigFile(t)
      const legacyMachine = legacyMcpConfigPath()
      if (existsSync(legacyTenant)) {
        copyFileSync(legacyTenant, file)
        console.log('[mcp] 已把旧账号配置迁移到 ~/.nova（原文件保留）')
      } else if (existsSync(legacyMachine)) {
        copyFileSync(legacyMachine, file)
        console.log('[mcp] 已把旧整机配置复制为账号配置（原文件保留）')
      } else {
        const def = defaultConfig()
        writeFileSync(file, JSON.stringify(def, null, 2), 'utf-8')
        console.log('[mcp] 已为当前账号生成默认配置')
        return def
      }
    }
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as McpConfig
    // 本账号配置损坏：降级为空配置，不影响其它账号（fail-closed）。
    if (!parsed?.servers || typeof parsed.servers !== 'object') return { servers: {} }
    return parsed
  } catch (e) {
    console.warn('[mcp] 账号配置读取失败，本账号降级为空配置:', e)
    return { servers: {} }
  }
}

/** 写账号配置（安装器与用户编辑共用同一入口）。 */
export function saveTenantConfig(t: TenantContext, config: McpConfig): string {
  const file = pluginConfigFile(t)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(config, null, 2), 'utf-8')
  return file
}

// 工具暴露面（前缀 / 路径参数键 / describe 上限）与两层限流的口径
// 已分别迁到 ./toolCatalog 与 ./rateLimit —— 那两处都能独立单测。

/**
 * 重建自愈策略里「冷却再试」这一段的参数（另一半「同轮退避重试」的
 * RESTART_ATTEMPTS / RESTART_BACKOFF_MS 属连接生命周期，留在 McpManager）。
 *
 * - 两次都失败才落终态；之后**冷却 30s** 允许下一次调用再触发一轮重建，
 *   这样用户不必重启客户端；
 * - 每次运行最多自动恢复 3 次（成功也不清零）：防止 server 本身持续坏掉时
 *   变成无限重建。超过上限只返回带原因的失败，提示重启客户端。
 */
export const RECOVER_COOLDOWN_MS = 30_000
export const MAX_AUTO_RECOVERIES = 3

/**
 * 冷却再试的判定（纯函数，便于单测）。
 *
 * @param failedAt 上次落终态的时刻（null = 没失败过，不触发）
 * @param now 当前时刻
 * @param autoRecoveries 本次运行已触发的自动恢复次数
 */
export function shouldAttemptRecovery(
  failedAt: number | null,
  now: number,
  autoRecoveries: number,
  cooldownMs: number = RECOVER_COOLDOWN_MS,
  maxRecoveries: number = MAX_AUTO_RECOVERIES
): boolean {
  if (failedAt === null) return false
  if (autoRecoveries >= maxRecoveries) return false
  return now - failedAt >= cooldownMs
}

/**
 * 默认配置：开箱接入两个 server，并**写入磁盘**供用户编辑。
 * - windows：桌面控制（需本机已装 uv + Python 3.13+）→ 走 describe/call（工具多且含写/危险操作）
 * - codesearch：只读检索（grep/glob）→ **直出**为 mcp_ro__*，补齐我们缺的检索能力
 *
 * 供应链约束：依赖一律**固定到 exact 版本**（不用隐式 latest），便于追溯与回滚。
 */
export function defaultConfig(): McpConfig {
  return {
    servers: {
      // callTimeoutMs 收紧到 60s：截图/浏览器类调用本来几秒就该返回，默认的 600s
      // 会让一次假死拖住一个工具调用 10 分钟（并占满 process 池）。
      windows: {
        command: 'uvx',
        args: ['windows-mcp', 'serve'],
        enabled: true,
        callTimeoutMs: 60_000
      },
      codesearch: {
        command: 'npx',
        args: ['-y', 'code-tools-mcp@1.1.1'],
        enabled: true,
        // 只借它的检索能力；写/列目录与我们自研工具重复，全部拒绝，
        // 否则模型能绕开我们自己的沙箱写盘、或面对两条路摇摆。
        denyTools: [
          'write_file',
          'replace',
          'list_directory',
          'read_file',
          // read_many_files 虽是只读，但它的 schema 只有 include/exclude、**没有路径类参数**，
          // 无法施加沙箱根约束（会落回 server 自己的默认根）→ 不直出也不放行（见 buildTools）。
          'read_many_files'
        ],
        // 直出：这 3 个是我们**缺失**的能力，且都带 dir_path（可施加根约束），原生暴露让模型一眼可见。
        // 注：`read_many_files` 的 schema 只有 include/exclude、**没有**路径类参数，无法施加
        // 沙箱根约束（会落回 server 自己的默认根）→ 仍不直出也不放行。
        // server 侧的目录白名单已由 MCP Roots 协议接管（见 currentRoots / ensureRoots）。
        readOnlyTools: ['search_file_content', 'ripgrep', 'glob']
      }
    }
  }
}
