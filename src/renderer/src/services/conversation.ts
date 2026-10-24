import { API_BASE_URL, DEFAULTS } from '@/utils/constants'
import type {
  Conversation,
  CreateConversationRequest,
  ConversationDetail,
  ToolResultRequest,
  ApprovalRequest,
  Checkpoint,
  RollbackRequest,
  RollbackResponse,
  UndoRollbackResponse,
  LatestRollbackResponse,
  MessageFeedback,
  FeedbackRating,
  ConversationUsage,
  SubAgentRun
} from '@shared/types'
import { apiGet, apiPost, apiDelete } from './api'
import { streamSSE, type SSECallbacks } from './sse'

/**
 * POST /api/conversations
 */
export async function createConversation(
  body: CreateConversationRequest
): Promise<Conversation> {
  return apiPost<Conversation>(`${API_BASE_URL}/conversations`, body)
}

/**
 * GET /api/conversations?projectPath=xxx
 * projectPath 缺省时返回全部会话；指定则只返回该文件夹下的会话。
 */
export async function getConversations(projectPath?: string): Promise<Conversation[]> {
  const params = new URLSearchParams()
  if (projectPath) params.set('projectPath', projectPath)
  const qs = params.toString() ? `?${params.toString()}` : ''
  return apiGet<Conversation[]>(`${API_BASE_URL}/conversations${qs}`)
}

/**
 * GET /api/conversations/{id}?pageSize=20&before=ISO
 */
export async function getConversationDetail(
  id: number,
  params?: { pageSize?: number; before?: string; beforeId?: number }
): Promise<ConversationDetail> {
  const searchParams = new URLSearchParams()
  searchParams.set('pageSize', String(params?.pageSize ?? DEFAULTS.PAGE_SIZE))
  if (params?.before) searchParams.set('before', params.before)
  if (params?.beforeId != null) searchParams.set('beforeId', String(params.beforeId))

  return apiGet<ConversationDetail>(
    `${API_BASE_URL}/conversations/${id}?${searchParams.toString()}`
  )
}

/**
 * DELETE /api/conversations/{id}
 */
export async function deleteConversation(id: number): Promise<void> {
  return apiDelete<void>(`${API_BASE_URL}/conversations/${id}`)
}

/**
 * POST /api/conversations/{id}/cancel
 */
export async function cancelConversation(id: number): Promise<void> {
  return apiPost<void>(`${API_BASE_URL}/conversations/${id}/cancel`)
}

/**
 * POST /api/conversations/{id}/tool-result
 */
export async function submitToolResult(
  id: number,
  body: ToolResultRequest
): Promise<void> {
  return apiPost<void>(`${API_BASE_URL}/conversations/${id}/tool-result`, body)
}

/**
 * POST /api/conversations/{id}/approval
 */
export async function submitApproval(
  id: number,
  body: ApprovalRequest
): Promise<void> {
  return apiPost<void>(
    `${API_BASE_URL}/conversations/${id}/approval`,
    body,
    { timeoutMs: 15000 }
  )
}

/**
 * GET /api/conversations/{id}/checkpoints
 */
export async function getCheckpoints(id: number): Promise<Checkpoint[]> {
  return apiGet<Checkpoint[]>(`${API_BASE_URL}/conversations/${id}/checkpoints`)
}

/**
 * POST /api/conversations/{id}/rollback
 *
 * 单时间线 · 破坏式回退：撤销目标用户轮及其之后的消息/检查点/记忆/产物，
 * 返回影响面与被撤销的提问原文（供输入框回填）。不产生流、不续写。
 */
export async function rollbackConversation(
  id: number,
  body: RollbackRequest
): Promise<RollbackResponse> {
  return apiPost<RollbackResponse>(
    `${API_BASE_URL}/conversations/${id}/rollback`,
    body,
    { timeoutMs: 60_000 }
  )
}

/**
 * GET /api/conversations/{id}/rollbacks/latest
 * 最近一次仍可撤销的回退（恒 200，无可撤销项时 undoable=false）。
 */
export async function getLatestRollback(id: number): Promise<LatestRollbackResponse> {
  return apiGet<LatestRollbackResponse>(`${API_BASE_URL}/conversations/${id}/rollbacks/latest`)
}

/**
 * POST /api/conversations/{id}/rollback/{rollbackId}/undo
 * 撤销一次回退：恢复消息/检查点/产物并还原 HEAD；记忆不恢复。
 */
export async function undoRollback(
  id: number,
  rollbackId: number,
  discardAfter = false
): Promise<UndoRollbackResponse> {
  // discardAfter=true 只在用户确认「丢弃回退之后新增的对话」后传，后端据此决定是否软删那段
  const query = discardAfter ? '?discardAfter=true' : ''
  return apiPost<UndoRollbackResponse>(
    `${API_BASE_URL}/conversations/${id}/rollback/${rollbackId}/undo${query}`,
    {},
    { timeoutMs: 60_000 }
  )
}

/**
 * GET /api/conversations/{id}/feedback
 * 该会话所有「仍可见」消息的赞/踩评价（被回退的消息不返回）。
 */
export async function getFeedbacks(id: number): Promise<MessageFeedback[]> {
  return apiGet<MessageFeedback[]>(`${API_BASE_URL}/conversations/${id}/feedback`)
}

/**
 * POST /api/conversations/{id}/feedback
 * 提交或取消（rating = null）一条回答评价。同一条消息只有一条评价，重复提交即覆盖。
 */
export async function submitFeedback(
  id: number,
  messageId: number,
  rating: FeedbackRating | null
): Promise<MessageFeedback> {
  return apiPost<MessageFeedback>(`${API_BASE_URL}/conversations/${id}/feedback`, {
    messageId,
    rating
  })
}

/**
 * GET /api/conversations/{id}/usage
 * 任务计费：该会话按消息聚合的用量与金额。口径为一个回合的全部模型调用（含缓存命中与加价），
 * 金额由后端按已落库的 cost 汇总，未定价的调用不会被折算成 0 元。
 */
export async function getConversationUsage(id: number): Promise<ConversationUsage> {
  return apiGet<ConversationUsage>(`${API_BASE_URL}/conversations/${id}/usage`)
}

/**
 * GET /api/conversations/{id}/sub-agent-runs
 *
 * 子代理运行骨架：该会话全部子代理（按派发顺序）。用于**回放**已完成/已中断的回合 ——
 * 流式期间的子代理活在内存里，落库之后才能在这里拿回来。
 */
export async function getSubAgentRuns(id: number): Promise<SubAgentRun[]> {
  return apiGet<SubAgentRun[]>(`${API_BASE_URL}/conversations/${id}/sub-agent-runs`)
}

/**
 * GET /api/conversations/{id}/sub-agent-artifacts/{handle}
 *
 * 子代理完整产出（按 artifact 句柄）。卡片上的「查看完整产出」用它 ——
 * 骨架里的 summary 只是有界回执，真正的内容在这里。
 */
export async function getSubAgentArtifact(
  id: number,
  handle: string
): Promise<{ handle: string; agentCode: string | null; content: string; createdAt: string | null }> {
  return apiGet(
    `${API_BASE_URL}/conversations/${id}/sub-agent-artifacts/${encodeURIComponent(handle)}`
  )
}
