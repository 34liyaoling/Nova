import type { AgentRuntimeNode } from '@/stores/chatStore'
import { FILE_PATH_TOOLS } from '@/utils/toolCalls'
import { getToolLabel } from '@/components/tools/ToolCallCard'
import {
  buildRunSteps,
  splitRuns,
  LIVE_RUN_KEY,
  type TimelineStepData,
} from '@/components/chat/StepTimeline'
import type { Message } from '@shared/types'

/**
 * 产物索引：「这一轮/这段对话到底产出了什么」的唯一投影。
 *
 * <p>从 PreviewPane 抽出来，是因为总览页（Hub）也要用它 —— 搜索要能直达某一条产物，
 * 而「有哪些产物」必须与产物域列表、正文时间线**同源**（序号同源，点卡片才定位得到）。
 * 一处生成、两处消费，比各算一份更不容易分叉。</p>
 */

/** Names whose arguments usually reference a command. */
const CMD_TOOLS = new Set(['run_command', 'list_directory'])

function extractArg(raw: string | undefined, keys: string[]): string | undefined {
  if (!raw) return undefined
  try {
    const obj = JSON.parse(raw)
    for (const k of keys) {
      const v = obj?.[k]
      if (typeof v === 'string') return v
    }
    return undefined
  } catch {
    return undefined
  }
}

export interface DerivedArtifact {
  label: string
  path?: string
  command?: string
  result?: string
  /**
   * 来源步骤的定位键：回合稳定键 + 该步在回合**完整步骤序列**中的序号。
   * 用途只剩一个：总览搜索按文件路径命中时，用这两个值打开那一步的详情。
   */
  runKey: string
  index: number
  /**
   * 子代理条目：label 是子代理名、result 是它的回执摘要。
   * 有值时卡片换成子代理图标 —— 子代理与普通工具在汇总里长得一样的话，
   * 「谁干的活」就丢了。
   */
  agentInstanceId?: string
}

/**
 * 把一处工具步骤折成一张产物卡片。
 * 结果直接取步骤上的 result —— buildRunSteps 已按 toolCallId 配好，不再自己配一次。
 */
function toArtifact(
  runKey: string,
  index: number,
  step: Extract<TimelineStepData, { kind: 'tool' }>
): DerivedArtifact {
  const artifact: DerivedArtifact = {
    label: getToolLabel(step.call.name),
    runKey,
    index,
  }
  if (FILE_PATH_TOOLS.has(step.call.name)) {
    artifact.path = extractArg(step.call.argumentsText, ['path'])
  }
  if (CMD_TOOLS.has(step.call.name)) {
    artifact.command = extractArg(step.call.argumentsText, ['command', 'cwd'])
  }
  artifact.result = step.result
  return artifact
}

/**
 * 把一段步骤序列折成产物卡片，步骤序号即卡片上的定位序号。
 *
 * 子代理步骤（`agent`）同样入账：子代理干的活就是这一轮最重要的产物，
 * 只收工具步骤会让人以为「子代理什么都没产出」—— 它的产出在 agentMap 的摘要里，
 * 不在工具结果里。序号与正文时间线同源，点卡片仍能定位到那张子代理卡。
 */
function toolArtifacts(
  runKey: string,
  steps: TimelineStepData[],
  agentMap: Record<string, AgentRuntimeNode>
): DerivedArtifact[] {
  const out: DerivedArtifact[] = []
  steps.forEach((step, index) => {
    if (step.kind === 'tool') {
      out.push(toArtifact(runKey, index, step))
      return
    }
    if (step.kind === 'agent') {
      const node = agentMap[step.instanceId]
      // 节点缺失（骨架还没回来）时不入账：宁可少一条，也不要一张点不到的空卡。
      if (!node) return
      out.push({
        label: node.agentName,
        result: node.summary,
        runKey,
        index,
        agentInstanceId: step.instanceId,
      })
    }
  })
  return out
}

/**
 * 汇总整段对话的产物（= 工具调用）。
 *
 * 走 splitRuns + buildRunSteps，而不是自己再解析一遍消息：卡片上的序号必须与正文
 * 时间线渲染的序号**同源**，否则点卡片会定位到另一步。分组规则、步骤序、结果配对
 * 三件事都交给那一套，这里只做筛选与投影。
 *
 * `live` 非空时（状态非 idle，含已结束的 `done` —— 它不等于 idle），末尾那个助手回合
 * 由流式气泡定格渲染：它的步骤键是 `live:N`、序号来自 buildStreamingSteps，落库副本
 * 不进正文。因此可见范围必须按 MessageList.displayItems 的同一条规则截断，并把该轮
 * 产物改从 live.steps 生成 —— 否则卡片点下去找不到锚点、静默失效。
 */
export function deriveArtifacts(
  messages: Message[],
  live: { steps: TimelineStepData[] } | null,
  /** 子代理骨架的 `tool_call_id → instanceId` 索引：把 sub_agent__* 工具卡换成子代理条目。 */
  toolCallIndex: Map<string, string>,
  /** 子代理扁平节点索引（回放骨架 + 流式节点合并），条目正文从这里取。 */
  agentMap: Record<string, AgentRuntimeNode>
): DerivedArtifact[] {
  const items = splitRuns(messages)

  let end = items.length
  if (live) {
    let lastUserIdx = -1
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === 'user') lastUserIdx = i
    }
    // 与 displayItems 一致：没有用户消息时正文列表为空，只剩流式气泡那一轮。
    end = lastUserIdx >= 0 ? lastUserIdx + 1 : 0
  }

  const out: DerivedArtifact[] = []
  for (const group of items.slice(0, end)) {
    if (group.kind !== 'run') continue
    // 必须与正文时间线传同一个索引：不传的话 sub_agent__* 会以工具卡身份入场，
    // 汇总里就是一条名叫 `sub_agent__coding_agent` 的「工具」，等于没汇总。
    out.push(
      ...toolArtifacts(group.runKey, buildRunSteps(group.messages, toolCallIndex), agentMap)
    )
  }
  // 流式回合排在最后，追加在后面即保持时间顺序。
  if (live) out.push(...toolArtifacts(LIVE_RUN_KEY, live.steps, agentMap))
  return out
}
