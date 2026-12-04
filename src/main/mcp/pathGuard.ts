/**
 * 只读直出工具的「根约束 + 路径归一」闸门。
 *
 * <p>从 `McpManager.ts` 的 dispatchDirect 里整段抽出。它是整条 MCP 链路里
 * **唯一**决定"这次检索能不能出沙箱"的地方，却原来夹在 60 行业务流程中间，
 * 想单测就得先造出 client / catalog / route。抽成纯函数后，入口只剩参数。</p>
 *
 * <p>核心不变量：**检查用路径与执行用路径必须是同一个值**。所以每个已给的路径参数
 * 都要改写为「授权时那份规范化绝对路径」再转发；否则 `{"path":"."}` 能通过校验，
 * 却让 MCP server 按它自己的 cwd（Electron 进程 cwd）解析，读到沙箱之外。</p>
 *
 * <p>四条 fail-closed 分支（宁可拒绝，也不退化成子进程默认 cwd）：</p>
 * <ol>
 *   <li>无会话上下文 —— 无法确定可读范围；</li>
 *   <li>路径参数超出授权范围；</li>
 *   <li>工具声明了路径类参数但拿不到会话根；</li>
 *   <li>工具没有路径类参数，且配置没显式放开 `exposeReadOnlyWithoutPath`。</li>
 * </ol>
 */

import {
  authorizeReadPathForConversation,
  resolveProjectRootForConversation
} from '../ipc/fileHandlers'
import { PATH_ARG_KEYS, pathArgKeyOf, validateArgs } from './toolCatalog'

export interface PathGuardInput {
  server: string
  toolName: string
  inputSchema: Record<string, unknown> | undefined
  args: Record<string, unknown>
  conversationId: number | undefined
  /** 配置项：允许「无路径类参数」的只读工具直出（非文件系统类服务才该开）。 */
  exposeReadOnlyWithoutPath: boolean
}

export type PathGuardResult =
  | { ok: true; args: Record<string, unknown>; root: string | null }
  | { ok: false; error: string }

export async function guardPathArgs(input: PathGuardInput): Promise<PathGuardResult> {
  const { server, toolName, inputSchema, args, conversationId, exposeReadOnlyWithoutPath } = input

  // 1) 无会话上下文时无法确定可读范围：fail-closed 直接拒绝，而不是退化成子进程默认 cwd。
  if (conversationId === undefined) {
    return { ok: false, error: '缺少会话上下文，无法确定可读范围，已拒绝该检索' }
  }

  const effectiveArgs: Record<string, unknown> = { ...args }
  const properties = (inputSchema?.properties ?? {}) as Record<string, unknown>
  // 未声明的字段既不能满足根约束，也不能交给不同 parser 自行解释。
  const unknownKey = Object.keys(args).find((k) => !Object.prototype.hasOwnProperty.call(properties, k))
  if (unknownKey) return { ok: false, error: `参数校验失败：未知参数 ${unknownKey}` }

  const declaredPathKeys = PATH_ARG_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(properties, k))
  const invalidPathKey = declaredPathKeys.find((k) => args[k] != null && typeof args[k] !== 'string')
  if (invalidPathKey) return { ok: false, error: `参数 ${invalidPathKey} 必须为路径字符串` }
  const presentPathKeys = declaredPathKeys.filter(
    (k) => typeof args[k] === 'string' && (args[k] as string).trim() !== ''
  )

  // 本次调用实际使用的会话根：调用方据此把根推给 server（MCP Roots 协议）。
  let effectiveRoot: string | null = null
  for (const k of presentPathKeys) {
    const auth = await authorizeReadPathForConversation(conversationId, args[k] as string)
    // 2) 超出授权范围。
    if (!auth.ok) return { ok: false, error: `路径超出可用范围：${auth.error}` }
    effectiveRoot = auth.root
    effectiveArgs[k] = auth.resolvedPath
  }

  // 未给路径但工具声明了某个"路径类"参数：默认注入项目根，避免落到 Electron 的进程 cwd。
  const injectKey = pathArgKeyOf(inputSchema)
  // null/空白路径也必须变成确定的会话根，不能让 server 采用进程 cwd。
  for (const key of declaredPathKeys) {
    if (key in effectiveArgs && !presentPathKeys.includes(key)) delete effectiveArgs[key]
  }
  if (presentPathKeys.length === 0 && injectKey) {
    try {
      effectiveRoot = await resolveProjectRootForConversation(conversationId)
      effectiveArgs[injectKey] = effectiveRoot
    } catch (e) {
      // 3) 取根失败**不能**放任转发：此时没有可施加的沙箱根，server 会按它自己的
      //    cwd 解析路径，等于在沙箱外检索。
      console.warn(`[mcp:${server}] ${toolName} 会话根目录不可用，已拒绝执行:`, e)
      return { ok: false, error: '会话根目录不可用，无法施加沙箱约束，已拒绝执行' }
    }
  } else if (presentPathKeys.length === 0 && !injectKey && !exposeReadOnlyWithoutPath) {
    // 4) 无路径类参数：直出前已要求声明路径（除非配置显式放开了非文件系统的只读服务）。
    //    未放开的走到这里说明调用绕过了直出校验，保持 fail-closed。
    console.warn(`[mcp:${server}] ${toolName} 无路径类参数，无法施加沙箱根约束，已拒绝`)
    return { ok: false, error: `${toolName} 无法施加沙箱根约束，已拒绝执行` }
  }

  const invalid = validateArgs(inputSchema, effectiveArgs)
  if (invalid) return { ok: false, error: `参数校验失败：${invalid}` }

  return { ok: true, args: effectiveArgs, root: effectiveRoot }
}
