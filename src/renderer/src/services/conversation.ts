import { API_BASE_URL, DEFAULTS } from '@/utils/constants'
import type {
  Conversation,
  CreateConversationRequest,
  ConversationDetail,
  ToolResultRequest,
  ApprovalRequest,
  Checkpoint,
  BacktrackRequest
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
 * GET /api/conversations
 */
export async function getConversations(): Promise<Conversation[]> {
  return apiGet<Conversation[]>(`${API_BASE_URL}/conversations`)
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
  return apiPost<void>(`${API_BASE_URL}/conversations/${id}/approval`, body)
}

/**
 * GET /api/conversations/{id}/checkpoints
 */
export async function getCheckpoints(id: number): Promise<Checkpoint[]> {
  return apiGet<Checkpoint[]>(`${API_BASE_URL}/conversations/${id}/checkpoints`)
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
