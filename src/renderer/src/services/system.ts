import { API_BASE_URL } from '@/utils/constants'
import type { AgentSystem, AgentInfo } from '@shared/types'
import { apiGet, apiPost, apiPut, apiDelete } from './api'

/**
 * Agent System（工作台）接口，对应后端 AgentSystemController。
 *
 * `getSystems` 正在被使用（workspaceStore.loadSystems → 决定当前工作台，
 * 进而影响 getToolsForCurrentSystem 与 system prompt）。
 *
 * 下面 4 个写接口对应当前仍然存活的后端端点，但前端尚无工作区管理界面调用，
 * 处于「已实现、未接线」状态 —— 接入管理界面时直接复用，不要改写成第二份实现。
 */

/**
 * GET /api/agent/systems
 * Returns all agent systems with their configured agents.
 */
export async function getSystems(): Promise<AgentSystem[]> {
  return apiGet<AgentSystem[]>(`${API_BASE_URL}/agent/systems`)
}

/**
 * POST /api/agent/systems
 * Creates a new agent system (full entity).
 */
export async function createSystem(
  body: Omit<AgentSystem, 'agents'> & { agents?: AgentInfo[] }
): Promise<AgentSystem> {
  return apiPost<AgentSystem>(`${API_BASE_URL}/agent/systems`, body)
}

/**
 * PUT /api/agent/systems/{code}
 * Updates an agent system (partial update).
 */
export async function updateSystem(
  code: string,
  body: Partial<AgentSystem>
): Promise<AgentSystem> {
  return apiPut<AgentSystem>(`${API_BASE_URL}/agent/systems/${code}`, body)
}

/**
 * DELETE /api/agent/systems/{code}
 */
export async function deleteSystem(code: string): Promise<void> {
  return apiDelete<void>(`${API_BASE_URL}/agent/systems/${code}`)
}

/**
 * PUT /api/agent/systems/{code}/agents
 * Replaces the agent list for a system with the given prompt codes.
 * Returns the updated agent info array.
 */
export async function updateSystemAgents(
  code: string,
  promptCodes: string[]
): Promise<AgentInfo[]> {
  return apiPut<AgentInfo[]>(
    `${API_BASE_URL}/agent/systems/${code}/agents`,
    promptCodes
  )
}
