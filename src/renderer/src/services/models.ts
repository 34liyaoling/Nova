import { API_BASE_URL } from '@/utils/constants'
import type { ModelInfo, ModelParams, ModelsResponse } from '@shared/types'
import { apiDelete, apiGet, apiPut } from './api'

/**
 * GET /api/models
 * Returns the list of available LLM models and the default model.
 *
 * This endpoint does not require authentication, but using the
 * `apiGet` wrapper (which sends credentials) is harmless.
 */
export async function getModels(): Promise<ModelsResponse> {
  return apiGet<ModelsResponse>(`${API_BASE_URL}/models`)
}

/**
 * PUT /api/models/{id}/params
 * 更新指定模型的参数覆盖，请求体直接是参数对象。
 * 返回更新后的单个模型条目。
 */
export async function updateModelParams(
  id: string,
  params: ModelParams
): Promise<ModelInfo> {
  return apiPut<ModelInfo>(`${API_BASE_URL}/models/${encodeURIComponent(id)}/params`, params)
}

/**
 * DELETE /api/models/{id}/params
 * 清除指定模型的参数覆盖，恢复为默认值。
 * 返回更新后的单个模型条目。
 */
export async function resetModelParams(id: string): Promise<ModelInfo> {
  return apiDelete<ModelInfo>(`${API_BASE_URL}/models/${encodeURIComponent(id)}/params`)
}
