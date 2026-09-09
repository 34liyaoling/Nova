import { API_BASE_URL } from '@/utils/constants'
import type { AgentSystem, AgentInfo } from '@shared/types'
import { apiGet, apiPost, apiPut, apiDelete } from './api'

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
