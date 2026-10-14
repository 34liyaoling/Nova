import { API_BASE_URL } from '@/utils/constants'
import type { AgentSystem } from '@shared/types'
import { apiGet } from './api'

/**
 * Agent System（工作台）接口，对应后端 AgentSystemController。
 *
 * `getSystems` 正在被使用（workspaceStore.loadSystems → 决定当前工作台，
 * 进而影响 system prompt 与后端工具白名单）。
 *
 * 工作台的写操作（创建/更新/停用/团队关联）是对全员共享配置的运维动作，
 * 后端已整体迁入管理面 `/api/admin/agent-systems`（2026-10-13 审查 C-1），
 * 用户态只剩 GET。桌面端**不要**在此新增写绑定 —— 那类界面属于 admin-ui。
 */

/**
 * GET /api/agent/systems
 * Returns all agent systems with their configured agents.
 */
export async function getSystems(): Promise<AgentSystem[]> {
  return apiGet<AgentSystem[]>(`${API_BASE_URL}/agent/systems`)
}
