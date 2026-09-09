import { API_BASE_URL } from '@/utils/constants'
import type { AgentSystem, MultiAgentTaskRequest, ToolResultRequest, ApprovalRequest } from '@shared/types'
import { apiGet, apiPost } from './api'
import { streamSSE, type SSECallbacks } from './sse'

/**
 * GET /api/agent/systems
 * Returns all agent systems with their configured agents.
 */
export async function getSystems(): Promise<AgentSystem[]> {
  return apiGet<AgentSystem[]>(`${API_BASE_URL}/agent/systems`)
}

/**
 * POST /api/agent/multi-tasks
 * Streams the multi-agent task execution via SSE — same event format
 * as the conversation message stream.
 */
export async function streamMultiAgentTask(
  body: MultiAgentTaskRequest,
  callbacks: SSECallbacks,
  signal?: AbortSignal
): Promise<void> {
  const url = `${API_BASE_URL}/agent/multi-tasks`
  return streamSSE(url, body, callbacks, signal)
}

/**
 * POST /api/agent/tasks/{taskId}/tool-result
 * 子代理触发 tool_call 时回传结果 —— 用 agent_role_start 事件里的 taskId，
 * 不是 conversationId。
 */
export async function submitAgentToolResult(
  taskId: number,
  body: ToolResultRequest
): Promise<void> {
  return apiPost<void>(`${API_BASE_URL}/agent/tasks/${taskId}/tool-result`, body)
}

/**
 * POST /api/agent/tasks/{taskId}/approval
 * 子代理需要审批时回传决策 —— 用 agent_role_start 事件里的 taskId。
 */
export async function submitAgentApproval(
  taskId: number,
  body: ApprovalRequest
): Promise<void> {
  return apiPost<void>(`${API_BASE_URL}/agent/tasks/${taskId}/approval`, body)
}
