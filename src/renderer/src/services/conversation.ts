import { API_BASE_URL, DEFAULTS } from '@/utils/constants'
import type {
  Conversation,
  CreateConversationRequest,
  ConversationDetail,
  ToolResultRequest,
  ApprovalRequest,
  Checkpoint,
  RollbackRequest,
  RollbackResponse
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
