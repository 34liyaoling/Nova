import type { SubAgentRun } from '@shared/types'
import type { AgentRuntimeNode, AgentViewStep } from '@/stores/chatStore'

/**
 * 把服务端的子代理骨架还原成渲染用的扁平 `agentMap`。
 *
 * <p>形状必须与流式期间（`chatStore` 的 onAgentQueued / onAgentStart）完全一致，
 * 否则同一段对话在「刷新前」和「刷新后」会长得不一样 —— 那种漂移比看不到更难排查。
 * 两处唯一的差别是 steps：回放没有每步流水（后端按设计不存），只保留身份 + 状态 + 摘要，
 * 明细走 artifact 的「查看完整产出」。</p>
 */
export function buildAgentMapFromRuns(runs: SubAgentRun[]): Record<string, AgentRuntimeNode> {
  const map: Record<string, AgentRuntimeNode> = {}
  for (const r of runs) {
    map[r.instanceId] = {
      instanceId: r.instanceId,
      parentId: r.parentInstanceId ?? null,
      // path 只用于展示层级；回放时没有完整的「a > b」路径，用 agentCode 占位。
      path: r.agentCode ?? r.instanceId,
      agentId: r.agentCode ?? r.instanceId,
      agentName: r.agentName ?? r.agentCode ?? r.instanceId,
      agentAvatar: r.agentAvatar ?? undefined,
      status: r.status,
      summary: r.summary ?? undefined,
      artifactHandle: r.artifactHandle ?? undefined,
      steps: [],
    }
  }

  // 嵌套关系：把内层子代理挂到父节点的 steps 里（与 agent_start 的挂法一致）。
  // 倒序遍历没有特殊含义，只是让「父在前、子在后」的插入顺序不影响结果。
  for (const r of runs) {
    const parentId = r.parentInstanceId
    if (!parentId) continue
    const parent = map[parentId]
    if (!parent) continue
    const step: AgentViewStep = { kind: 'agent', instanceId: r.instanceId }
    if (parent.steps.some((s) => s.kind === 'agent' && s.instanceId === r.instanceId)) continue
    map[parentId] = { ...parent, steps: [...parent.steps, step] }
  }
  return map
}

/**
 * `tool_call_id → instanceId` 索引。
 *
 * <p>回放时，主管消息里那次 `sub_agent__*` 调用会以普通工具卡的形式出现。
 * 有了这个索引，`buildRunSteps` 就能把它替换成子代理卡片 ——
 * 否则同一件事会显示两遍（一张没有意义的工具卡 + 一张子代理卡）。</p>
 */
export function buildToolCallIndex(runs: SubAgentRun[]): Map<string, string> {
  const index = new Map<string, string>()
  for (const r of runs) {
    if (r.toolCallId) index.set(r.toolCallId, r.instanceId)
  }
  return index
}

/** 按回合（起始用户消息 id）切分：渲染每一轮时只取自己那几个子代理。 */
export function groupRunsByTurn(runs: SubAgentRun[]): Map<number, SubAgentRun[]> {
  const grouped = new Map<number, SubAgentRun[]>()
  for (const r of runs) {
    if (r.userMessageId == null) continue
    const list = grouped.get(r.userMessageId)
    if (list) list.push(r)
    else grouped.set(r.userMessageId, [r])
  }
  return grouped
}
