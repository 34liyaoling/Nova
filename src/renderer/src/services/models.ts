import { API_BASE_URL } from '@/utils/constants'
import type { ModelsResponse } from '@shared/types'
import { apiGet } from './api'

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
