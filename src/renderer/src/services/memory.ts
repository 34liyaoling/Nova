import { API_BASE_URL } from '@/utils/constants'
import type { CloudMemory, CloudMemoryCreate } from '@shared/types'
import { apiDelete, apiGet, apiPost, apiPut } from './api'

/**
 * 云端记忆（用户画像）管理接口。
 *
 * <p>范围只有 global 层：会话记忆跟对话绑定，用户看对话即可；项目记忆在用户本机，
 * 由 `window.nova.readProjectMemory` 直接读文件，不经过服务端。</p>
 */

/** GET /api/memory */
export async function listCloudMemories(projectPath?: string | null): Promise<CloudMemory[]> {
  const query = projectPath ? `?projectPath=${encodeURIComponent(projectPath)}` : ''
  return apiGet<CloudMemory[]>(`${API_BASE_URL}/memory${query}`)
}

/** POST /api/memory —— 同标题已存在时走版本链覆盖，不会出现两条。 */
export async function createCloudMemory(body: CloudMemoryCreate): Promise<CloudMemory> {
  return apiPost<CloudMemory>(`${API_BASE_URL}/memory`, body)
}

/** PUT /api/memory/{id} —— 只改正文。标题是记忆主键，改名请删旧建新。 */
export async function updateCloudMemory(id: number, content: string): Promise<CloudMemory> {
  return apiPut<CloudMemory>(`${API_BASE_URL}/memory/${id}`, { content })
}

/** DELETE /api/memory/{id} —— 软删，每日清理任务 30 天后物理回收。 */
export async function deleteCloudMemory(id: number): Promise<void> {
  await apiDelete(`${API_BASE_URL}/memory/${id}`)
}

/** PUT /api/memory/{id}/pin?pinned= —— 切换「规矩」标记。 */
export async function pinCloudMemory(id: number, pinned: boolean): Promise<void> {
  await apiPut<void>(`${API_BASE_URL}/memory/${id}/pin?pinned=${pinned ? 'true' : 'false'}`)
}

/**
 * PUT /api/memory/batch —— 整篇编辑后批量同步（标题为键：存在→更新、新增→创建、消失→删除）。
 *
 * <p>为什么不是逐条调 CRUD：一次编辑可能改多条、合并、删除，逐条请求中途失败会留下半成品。
 * 服务端在单事务里完成整份同步。</p>
 */
export async function replaceAllCloudMemories(
  entries: Array<{ title: string; content: string; type?: string }>,
  projectPath?: string | null
): Promise<CloudMemory[]> {
  return apiPut<CloudMemory[]>(`${API_BASE_URL}/memory/batch`, { entries, projectPath })
}
