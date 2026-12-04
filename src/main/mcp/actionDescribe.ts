/**
 * 一次 MCP 工具调用的风险画像（审批卡用）。
 *
 * <p>从 `McpManager.ts` 的 describeAction 整段抽出。它是"这条 MCP 调用会做什么"的
 * 唯一裁决点，直接决定审批卡怎么措辞、要不要拦；原来它与连接生命周期共处一个类，
 * 想验证它必须先造出 client / route / catalog 三份状态。</p>
 *
 * <p>与命令画像的关系：同一套结构（`ActionProfile`），只是"命令"这一维换成
 * "server 声明 / 名字特征"。路径维度仍然是我们自己实测的 —— 那是最可信的一层。</p>
 *
 * <p>依赖全部由参数注入：`route`（工具名 → 路由）、`catalog`（server → 子工具定义）、
 * `isTrusted`（信任表）。任一处取不到都按最保守口径处理。</p>
 */

import type { ActionProfile, ActionTarget, DescribeActionRequest } from '../../shared/types'
import type { McpToolDef } from './McpClient'
import { actionKeyOf, classifyMcpAction } from '../sandbox/actionProfile'
import type { McpRoute } from './toolCatalog'
import { declaredPathKeysOf } from './toolCatalog'
import { classifyPathForConversation } from '../ipc/fileHandlers'

export interface DescribeActionInput {
  req: DescribeActionRequest
  /** 工具名 → 路由（describe / call / direct）。 */
  route: Map<string, McpRoute>
  /** server → 该 server 的全部子工具定义。 */
  catalog: Map<string, McpToolDef[]>
  /** 该 server 是否被用户标记为可信。 */
  isTrusted: (server: string) => boolean
}

/** @returns null = 未知工具（未注册，或 server 未就绪）。 */
export async function describeMcpAction(input: DescribeActionInput): Promise<ActionProfile | null> {
  const { req, route, catalog, isTrusted } = input
  const r = route.get(req?.tool)
  if (!r) return null
  const trusted = isTrusted(r.server)
  const args = (req.args ?? {}) as Record<string, unknown>

  // describe 元工具只返回工具元数据，不产生任何副作用：直接按只读处理。
  if (r.kind === 'describe') {
    const cls = { effect: 'read' as const, basis: 'schema' as const, irreversible: false, external: false }
    return {
      kind: 'mcp',
      tool: req.tool,
      verb: null,
      command: '',
      cwd: '',
      targets: [],
      irreversible: false,
      effect: cls.effect,
      basis: cls.basis,
      mcp: { server: r.server, tool: 'describe', trusted, external: false },
      key: actionKeyOf(req.tool, '', '')
    }
  }

  // direct：子工具就是路由里那个；call：子工具名在参数 args.tool 里。
  const subName = r.kind === 'direct' ? (r.tool ?? '') : String(args.tool ?? '')
  const callArgs =
    r.kind === 'direct'
      ? args
      : ((args.arguments as Record<string, unknown> | undefined) ?? {})
  const def = (catalog.get(r.server) ?? []).find((d) => d.name === subName)

  const declared = declaredPathKeysOf(def?.inputSchema)
  const targets: ActionTarget[] = []
  let cwd = ''
  for (const key of declared) {
    const raw = callArgs[key]
    if (typeof raw !== 'string' || !raw.trim()) continue
    const classified = await classifyPathForConversation(req.conversationId, raw)
    if (!classified) continue
    if (!cwd) cwd = classified.root
    // 只把"确实在外面"的记成目标：范围内的路径不需要摆到用户面前。
    if (!classified.inScope) targets.push({ path: classified.resolvedPath, reason: 'out-of-scope' })
  }

  const cls = classifyMcpAction({
    tool: subName,
    annotations: def?.annotations,
    trusted
  })

  return {
    kind: 'mcp',
    tool: req.tool,
    verb: null,
    command: '',
    cwd,
    targets,
    irreversible: cls.irreversible,
    effect: cls.effect,
    basis: cls.basis,
    mcp: {
      server: r.server,
      tool: subName,
      trusted,
      external: cls.external,
      title: cls.title
    },
    key: actionKeyOf(req.tool, `${subName}|${JSON.stringify(callArgs)}`, cwd)
  }
}
