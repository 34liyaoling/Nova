import { API_BASE_URL, DEFAULTS } from '@/utils/constants'
import type {
  Conversation,
  CreateConversationRequest,
  ConversationDetail,
  ToolResultRequest,
  ApprovalRequest,
  Checkpoint,
  BacktrackRequest,
  Branch,
  SwitchBranchRequest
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
  params?: { pageSize?: number; before?: string }
): Promise<ConversationDetail> {
  const searchParams = new URLSearchParams()
  searchParams.set('pageSize', String(params?.pageSize ?? DEFAULTS.PAGE_SIZE))
  if (params?.before) searchParams.set('before', params.before)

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
 * GET /api/conversations/{id}/branches
 * 返回该会话的全部分支（主线 + 各回溯分支）。
 */
export async function getBranches(id: number): Promise<Branch[]> {
  return apiGet<Branch[]>(`${API_BASE_URL}/conversations/${id}/branches`)
}

/**
 * POST /api/conversations/{id}/switch-branch
 * 纯 HEAD 切换：不触发 LLM 生成、不增删消息、不改记忆。返回 204，无响应体。
 */
export async function switchBranch(
  id: number,
  branchId: number | null
): Promise<void> {
  const body: SwitchBranchRequest = { branchId }
  return apiPost<void>(`${API_BASE_URL}/conversations/${id}/switch-branch`, body)
}

/**
 * POST /api/conversations/{id}/backtrack
 * Returns an SSE stream (same format as messages/stream).
 */
export async function backtrack(
  id: number,
  body: BacktrackRequest,
  callbacks: SSECallbacks,
  signal?: AbortSignal
): Promise<void> {
  const url = `${API_BASE_URL}/conversations/${id}/backtrack`
  return streamSSE(url, body, callbacks, signal)
}

// Re-export streamMessage for convenience so callers can import both
// conversation helpers and the message streamer from the same module.
export { streamMessage } from './sse'
