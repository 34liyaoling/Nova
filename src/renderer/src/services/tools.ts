import type { ToolExecutionResult } from '@shared/types'
import { isMcpTool } from '@/services/mcp'
import { tryAcquire } from '@/services/toolAdmission'
import { useAuthStore } from '@/stores/authStore'

// Note: `window.nova` is typed globally by src/preload/index.d.ts
// (interface NovaAPI). The preload exposes it via contextBridge when
// running inside Electron. In web mode it is undefined at runtime, so
// we use optional chaining (`window.nova?.isElectron`) to guard access.

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

/** 项目记忆目录模式的单行摘要：压平换行后截断，避免一条记忆把回填内容撑满。 */
function briefMemory(content: string): string {
  const flat = content.replace(/\s+/g, ' ').trim()
  if (!flat) return '（无正文）'
  return flat.length <= 80 ? flat : `${flat.slice(0, 80)}…`
}

/**
 * Execute a tool call locally.
 *
 * - When running inside Electron (`window.nova.isElectron`), delegates to
 *   the preload bridge which calls the main process via IPC.
 * - In web mode (no Electron), returns a simulated response so the chat
 *   flow can still be demonstrated.
 *
 * `conversationId` 用于让主进程按会话解析沙箱根，避免多会话共用同一工作目录。
 *
 * `signal` 是本回合的取消信号（chatStore.run.abortController.signal）：
 * - 执行前检查：回合已取消时**尚未启动的工具不启动**（对齐 Claude Code 的
 *   「每个要开始新工作的位置先查 signal」）；
 * - 执行中的 IPC invoke 本身不可中断（Electron invoke 语义），真正终止在跑的
 *   进程 / MCP 调用由主进程的取消通道完成（cancelRunningCommands /
 *   mcp.cancelTools）—— signal 负责「不开始」与「不提交」两道闸。
 */
export async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
  conversationId?: number,
  signal?: AbortSignal
): Promise<ToolExecutionResult> {
  // 取消检查点一：工具未启动则不启动。取消与完成竞态时可能误判——无害：
  // 回合已终结，结果不会被提交（见 executeAndSubmitTool 检查点三）。
  if (signal?.aborted) {
    return { success: false, error: '任务已取消，工具未执行' }
  }

  if (window.nova?.isElectron) {
    // 准入闸门：按资源类别分池限流（process：MCP / run_command，local：文件操作）。
    // 拿不到名额时返回失败结果（**不抛异常**）——上游会把它当作工具结果回灌给模型，
    // 回合继续；release 在 finally 中归还，避免异常路径泄漏名额。
    const admission = tryAcquire(toolName, conversationId)
    if (!admission.ok) {
      return { success: false, error: admission.error }
    }

    try {
      // LLM 可能用 path / dirPath / filePath 等不同 key 表达路径，统一兼容取第一个非空。
      const pathArg = (): string | undefined => {
        const v = args?.path ?? args?.dirPath ?? args?.filePath
        return typeof v === 'string' && v.trim() ? v : undefined
      }

      // MCP 工具：由主进程的 MCP 客户端执行（连接本地 server），前端只做转发、不做决策。
      // conversationId 供只读工具做沙箱根约束。
      if (isMcpTool(toolName)) {
        const res = await window.nova.mcp.callTool(toolName, args, conversationId)
        return res.success
          ? { success: true, data: res.data ?? '' }
          : { success: false, error: res.error ?? 'MCP 工具执行失败' }
      }

      switch (toolName) {
        case 'read_file': {
          // 分页参数容忍字符串（部分模型会把数字写成字符串），非法值交给主进程按缺省处理。
          const num = (v: unknown): number | undefined => {
            const n = typeof v === 'string' ? Number(v) : v
            return typeof n === 'number' && Number.isFinite(n) ? n : undefined
          }
          return await window.nova.readFile(
            pathArg() ?? '',
            conversationId,
            num(args?.offset),
            num(args?.limit)
          )
        }
        case 'write_file':
          return await window.nova.writeFile(
            pathArg() ?? '',
            (args?.content as string) ?? '',
            conversationId
          )
        case 'edit_file':
          return await window.nova.editFile(
            pathArg() ?? '',
            (args?.oldText as string) ?? '',
            (args?.newText as string) ?? '',
            conversationId
          )
        case 'run_command':
          return await window.nova.runCommand(
            (args?.command as string) ?? '',
            args?.cwd as string | undefined,
            conversationId,
            typeof args?.timeoutMs === 'number' ? args.timeoutMs : undefined,
            args?.background === true
          )
        case 'get_task_output':
          return await window.nova.getTaskOutput(
            (args?.taskId as string) ?? '',
            typeof args?.waitMs === 'number' ? args.waitMs : undefined,
            typeof args?.cursor === 'number' ? args.cursor : undefined
          )
        case 'kill_task':
          return await window.nova.killTask((args?.taskId as string) ?? '')
        case 'list_directory':
          return await window.nova.listDirectory(pathArg() ?? '', conversationId)
        case 'run_skill':
          return await window.nova.runSkill(
            (args?.name as string) ?? '',
            (args?.file as string) ?? undefined,
            conversationId,
            null,
            // 市场安装的技能按 user × device 隔离：这里带上当前登录用户，
            // 主进程才能把 ~/.nova/plugins/<userId>/<deviceId>/skills 纳入扫描。
            useAuthStore.getState().user?.userId ?? null
          )
        case 'save_project_memory': {
          // 项目记忆落在当前项目根下，路径由主进程按 conversationId 解析，渲染层不传路径——
          // 避免模型给出的路径与真实沙箱根不一致。
          const saved = await window.nova.saveProjectMemory(
            (args?.title as string) ?? '',
            (args?.content as string) ?? '',
            undefined,
            conversationId
          )
          return saved.ok
            ? {
                success: true,
                data: `已写入项目记忆「${String(args?.title ?? '')}」，当前共 ${saved.entries?.length ?? 0} 条。`
              }
            : { success: false, error: saved.error ?? '写入项目记忆失败' }
        }
        case 'read_project_memory': {
          const read = await window.nova.readProjectMemory(undefined, conversationId)
          if (!read.ok) return { success: false, error: read.error ?? '读取项目记忆失败' }
          const wantTitle = typeof args?.title === 'string' ? args.title.trim() : ''
          if (wantTitle) {
            const hit = read.entries.find((e) => e.title === wantTitle)
            return hit
              ? { success: true, data: `## ${hit.title}\n\n${hit.content}` }
              : { success: false, error: `未找到项目记忆：${wantTitle}` }
          }
          if (read.entries.length === 0) {
            return { success: true, data: '当前项目还没有任何记忆条目。' }
          }
          const lines = read.entries.map((e) => `- ${e.title} — ${briefMemory(e.content)}`)
          return {
            success: true,
            data: `【项目记忆目录：共 ${read.entries.length} 条】需要正文时用 title 指定。\n${lines.join('\n')}`
          }
        }
        default:
          return { success: false, error: `Unknown tool: ${toolName}` }
      }
    } finally {
      admission.release()
    }
  }

  // Fallback: simulate tool execution for web mode
  return {
    success: true,
    data: `[Simulated] ${toolName} executed with ${JSON.stringify(args)}`
  }
}

// ---------------------------------------------------------------------------
// 统一工具执行 / 提交入口（主管路径与子代理路径的唯一实现）
// ---------------------------------------------------------------------------

/** 工具入参的宽松解析：后端可能给 JSON 字符串或已解析对象。 */
export function parseToolArguments(raw?: string | Record<string, unknown>): unknown {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/**
 * 把执行结果（或抛出的错误）转换成回传给后端的 data 负载。
 */
export function buildToolResultData(
  success: boolean,
  result: ToolExecutionResult | undefined,
  caughtError: unknown
): unknown {
  if (success && result) {
    return result.data
  }
  if (caughtError instanceof Error) return caughtError.message
  if (typeof caughtError === 'string') return caughtError
  if (result?.error) return result.error
  return 'Tool execution failed'
}

/** 统一入口的返回：调用方据此写回界面（卡片 / 步骤 / toolResults）。 */
export interface ToolRunOutcome {
  success: boolean
  /** 已提交给后端的 data 负载。 */
  data: unknown
  /** 执行成功时的原始结果。 */
  result?: ToolExecutionResult
  /**
   * 因任务取消而未执行 / 未提交。UI 据此把工具卡片标为「已取消」
   * （而非 error——取消不是故障）。
   */
  cancelled?: boolean
}

/**
 * **统一工具执行 / 提交入口**：解析入参 → 执行本机工具 → 构造 data → 提交回后端。
 *
 * 主管（`onToolCalls`）与子代理（`onAgentToolExecute`）两条路径共用这一处实现，
 * 避免两份副本各自漂移。语义与原两处逐条一致：
 * - 执行抛错不算「提交失败」：转成 `success=false` + 结构化错误后**照常提交**；
 * - 提交失败（`submit` 抛出）向上抛，由调用方决定收尾策略（主管中止回合并报错、子代理静默）。
 *
 * 取消语义（signal 三道闸）：
 * - 检查点一（executeTool 入口）：未启动的工具不启动；
 * - 检查点二（本方法入口）：事件在飞行途中被取消时不执行；
 * - 检查点三（提交前）：已取消的回合不提交结果 —— 后端 /cancel 后已落库
 *   interrupted、不再等待 tool_result，提交只会成为无效流量。
 *
 * @param argumentsRaw 原始 arguments（JSON 字符串或对象）
 * @param submit       提交函数：`(success, data) => Promise<void>`，由调用方注入以复用其会话/状态处理
 * @param signal       本回合取消信号（chatStore.run.abortController.signal）
 */
export async function executeAndSubmitTool(
  toolName: string,
  argumentsRaw: unknown,
  conversationId: number | undefined,
  submit: (success: boolean, data: unknown) => Promise<void>,
  signal?: AbortSignal
): Promise<ToolRunOutcome> {
  // 检查点二：事件可能在 SSE 断前的飞行途中到达，执行前再拦一道。
  if (signal?.aborted) {
    return { success: false, data: '用户已取消该任务，工具未执行', cancelled: true }
  }

  let success = false
  let result: ToolExecutionResult | undefined
  let caughtError: unknown = null

  try {
    const args = parseToolArguments(argumentsRaw as string | Record<string, unknown> | undefined)
    result = await executeTool(toolName, args as Record<string, unknown>, conversationId, signal)
    success = result.success
  } catch (err) {
    caughtError = err
    success = false
  }

  // 检查点三：取消后不提交。注意这同时覆盖「工具执行中被杀」的路径——
  // run_command 被 kill 后主进程照常 resolve（stderr 带 user cancelled 标记），
  // 走到这里时 signal 已 aborted，结果不进后端，由 UI 的 cancelled 标记呈现。
  if (signal?.aborted) {
    return { success: false, data: '用户已取消该任务', cancelled: true, result }
  }

  const data = buildToolResultData(success, result, caughtError)
  await submit(success, data)
  return { success, data, result }
}
