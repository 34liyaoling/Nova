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

// ---------------------------------------------------------------------------
// 交互型工具：ask_user / update_plan
// ---------------------------------------------------------------------------
//
// 这两个工具不碰文件系统、不拉子进程，只把模型的意图交给界面并等结果。
//
// ask_user 的关键在于它返回一个**未决 Promise**：工具调用链上恰好没有超时
// （executeTool 的 await 链天然允许工具「活得比回合久」，后端也是挂着流上下文
// 等客户端 POST 结果），所以「等用户回答」不需要任何新协议。唯一的时限来自
// 后端 `agent.tool-wait.ask-user-seconds`——默认档只有 30 秒，必须单独配。

/** 一次提问最多几题（与工具 schema 的 maxItems 一致）。 */
const MAX_ASK_QUESTIONS = 4

export type PlanStepStatus = 'pending' | 'in_progress' | 'completed'

export interface PlanStep {
  title: string
  /** 现在进行时的同一句话，进度条上显示「正在重构错误处理」。 */
  activeForm?: string
  status: PlanStepStatus
}

/** 待用户回答的提问；界面据此渲染浮层。 */
export interface PendingAsk {
  id: number
  conversationId?: number
  questions: Record<string, unknown>[]
}

/** 用户的回答：键是题目的 header（或序号），值是选中的 label 或自由文本。 */
export type AskUserAnswer = Record<string, string | string[]>

const askUserWaiters = new Map<number, (answer: AskUserAnswer | null) => void>()
/**
 * 已被后端判定「提问超时」的 askId。
 *
 * <p>为什么单独记一个集合而不是直接 resolve(null)：`null` 在工具里表示「用户没答」，
 * 走的是 `success:false` 并**提交**给后端；超时这条路后端已经自行收尾（等不到结果就继续了），
 * 再提交一次只会撞「没有等待中的流上下文」。所以要用不同的收尾语义：不提交。</p>
 */
const expiredAskIds = new Set<number>()
let askUserSeq = 0
/** 界面注册的提问监听；为 null 表示当前环境不支持（web 模式 / 旧版本）。 */
let askUserListener: ((req: PendingAsk) => void) | null = null
/** 界面注册的计划监听。 */
let planListener: ((steps: PlanStep[], conversationId?: number) => void) | null = null

/** 由 chatStore 注册；切走会话或卸载时传 null 注销。 */
export function setAskUserListener(cb: ((req: PendingAsk) => void) | null): void {
  askUserListener = cb
}

/** 由 chatStore 注册计划监听。 */
export function setPlanListener(
  cb: ((steps: PlanStep[], conversationId?: number) => void) | null
): void {
  planListener = cb
}

/**
 * 用户作答后由界面调用。
 *
 * <p>返回 false 表示这次提问已经不存在（被取消、回合已收尾、会话已切换）。调用方
 * 必须提示「本轮已结束，你的选择没有生效」，不能静默丢弃——用户辛苦选完却石沉大
 * 海，比直接不让他选更糟。</p>
 */
export function answerAskUser(id: number, answer: AskUserAnswer): boolean {
  const resolve = askUserWaiters.get(id)
  if (!resolve) return false
  askUserWaiters.delete(id)
  resolve(answer)
  return true
}

/** 用户主动跳过 / 关闭浮层：按「未回答」处理，让模型走最保守方案。 */
export function dismissAskUser(id: number): boolean {
  const resolve = askUserWaiters.get(id)
  if (!resolve) return false
  askUserWaiters.delete(id)
  resolve(null)
  return true
}

/**
 * 后端判定提问超时（`agent_ask_expired`）后由界面调用：结束挂起的等待，且**不提交结果**。
 *
 * <p>与 {@link dismissAskUser} 的区别只在「要不要上报」：用户主动跳过算一次有效回答
 * （模型该知道用户选了「不答」），而后端等不到人已经自己往下走了，此时再补交一条
 * 迟到 20 分钟的结果，只会撞 400 并让前端把一条正常继续的回合标红。</p>
 *
 * @return false 表示这次提问已经不存在（已作答 / 已随回合取消 / 已超时过一次）
 */
export function expireAskUser(id: number): boolean {
  const resolve = askUserWaiters.get(id)
  if (!resolve) return false
  askUserWaiters.delete(id)
  expiredAskIds.add(id)
  resolve(null)
  return true
}

/** 把模型给的步骤收敛成可信形状：非法项丢弃，超量截断。 */
function normalizePlanSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return []
  const out: PlanStep[] = []
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const title = typeof r.title === 'string' ? r.title.trim() : ''
    if (!title) continue
    const status: PlanStepStatus =
      r.status === 'completed' || r.status === 'in_progress' ? r.status : 'pending'
    const activeForm = typeof r.activeForm === 'string' ? r.activeForm.trim() : ''
    out.push({ title, status, ...(activeForm ? { activeForm } : {}) })
  }
  return out
}

/**
 * 计划校验：不通过就把错误当工具结果回注，让模型自己改。
 *
 * <p>这比在提示词里叮嘱一百遍有效——模型对「工具报错」的敏感度远高于对系统提示的
 * 敏感度（Claude Code 的做法）。</p>
 */
function validatePlanSteps(steps: PlanStep[]): string | null {
  if (steps.length === 0) return '计划至少要有一个步骤'
  const running = steps.filter((s) => s.status === 'in_progress').length
  if (running > 1) {
    return `同时只能有一个步骤处于 in_progress，当前有 ${running} 个；请把其余的改为 pending 或 completed 后重新提交完整清单`
  }
  return null
}

/** 回答 → 回注给模型的文本。 */
function formatAskUserAnswer(
  questions: Record<string, unknown>[],
  answer: AskUserAnswer
): string {
  const lines: string[] = ['用户已回答：']
  questions.forEach((q, i) => {
    const key = typeof q.header === 'string' && q.header ? q.header : `问题${i + 1}`
    const picked = answer[key] ?? answer[String(i + 1)] ?? answer[String(i)]
    const text = Array.isArray(picked) ? picked.join('、') : picked
    lines.push(`- ${key}：${text ?? '（未选择）'}`)
  })
  return lines.join('\n')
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
        case 'ask_user': {
          // 交互型工具：不碰文件、不拉进程，只把问题交给界面并挂起等回答。
          const questions = Array.isArray(args?.questions)
            ? (args.questions as Record<string, unknown>[]).slice(0, MAX_ASK_QUESTIONS)
            : []
          if (questions.length === 0) {
            return {
              success: false,
              error: 'ask_user 未提供任何问题，请重新调用并给出 questions 数组'
            }
          }
          if (!askUserListener) {
            // 界面没有注册监听（web 模式 / 旧客户端）：不能挂起，否则回合永远等不到结果。
            return {
              success: false,
              error:
                '当前界面不支持向用户提问。请自行选择最保守的方案继续，并在最终回复中明确说明你的假设。'
            }
          }
          const askId = ++askUserSeq
          /**
           * abort 监听器要能摘下来。
           *
           * <p>`{ once: true }` 只保证「触发一次后自动移除」——如果用户正常回答了，
           * 监听器会一直挂在整轮的 signal 上直到回合结束。一轮里提问多次就累积多个，
           * 且每次 abort 都要逐个跑一遍（都是空操作，纯浪费）。回答完成即摘除。</p>
           */
          let onAbort: (() => void) | undefined
          const answer = await new Promise<AskUserAnswer | null>((resolve) => {
            askUserWaiters.set(askId, resolve)
            // 用户点停止：按「未回答」结束，不提交结果（提交也只会撞 400）。
            onAbort = () => {
              if (askUserWaiters.delete(askId)) resolve(null)
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            askUserListener?.({ id: askId, conversationId, questions })
          })
          if (onAbort) signal?.removeEventListener('abort', onAbort)
          if (expiredAskIds.delete(askId)) {
            // 后端等不到人已经按超时继续了：这条结果不能提交（见 expireAskUser 的说明），
            // 但要让界面如实显示「已超时」，而不是「用户取消」。
            return {
              success: false,
              error: '提问已超时（后端已按最保守方案继续），本次回答不会再送达模型',
              expired: true
            }
          }
          if (!answer) {
            return { success: false, error: '用户已取消本轮任务，提问未获回答' }
          }
          return { success: true, data: formatAskUserAnswer(questions, answer) }
        }
        case 'update_plan': {
          const steps = normalizePlanSteps(args?.steps)
          const invalid = validatePlanSteps(steps)
          if (invalid) return { success: false, error: invalid }
          planListener?.(steps, conversationId)
          const done = steps.filter((s) => s.status === 'completed').length
          return { success: true, data: `计划已更新：共 ${steps.length} 步，已完成 ${done} 步。` }
        }
        default:
          // 走到这里只可能是「后端下发了前端不认识的工具」——新后端 + 旧客户端，
          // 或工具刚下线但历史消息里仍有调用。给可操作提示，而不是 Unknown tool：
          // 模型读到这句会停止无谓重试，用户也知道该升级。
          return {
            success: false,
            error: `当前客户端不支持工具 ${toolName}（可能版本较旧或该工具已下线），请升级客户端后重试`
          }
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
  /**
   * 交互型工具被后端判超时后收尾：同样**未提交**，但与取消不同 ——
   * 回合还在正常继续，只是这个问题的答案不会再被模型看到。
   */
  expired?: boolean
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
  submit: (
    success: boolean,
    data: unknown,
    images?: import('@shared/types').ToolResultImage[]
  ) => Promise<void>,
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
  // 检查点四：后端已判超时的提问不回填。后端等不到人已经继续跑了，此时提交只会
  // 撞「没有等待中的流上下文」；工具卡片仍拿到错误文案，用户看得到「已超时」。
  if (result?.expired) {
    return { success, data, result, expired: true }
  }
  // 图片只在成功时回传：失败结果的 data 是错误文案，图片没有意义
  await submit(success, data, success ? result?.images : undefined)
  return { success, data, result }
}
