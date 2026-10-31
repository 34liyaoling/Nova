import { API_BASE_URL } from '@/utils/constants'
import type {
  PluginCatalogItem,
  PluginDetail,
  PluginInstallItem,
  PluginType
} from '@shared/types'
import { apiDelete, apiGet, apiPost } from './api'

/**
 * 插件市场 API。
 *
 * <p>目录是全局的（所有人看到同一份）；安装关系按 <b>user × device</b> 隔离。
 * 设备标识由主进程生成并持久化（Electron）/ localStorage（纯浏览器调试），
 * 每次请求都以 X-Device-Id 头带上，后端只信 JWT 里的 userId，设备 id 仅用于分区。</p>
 */

const DEVICE_STORAGE_KEY = 'nova_device_id'

let cachedDeviceId: string | null = null

export async function getDeviceId(): Promise<string> {
  if (cachedDeviceId) return cachedDeviceId
  const bridge = window.nova?.plugins
  if (bridge) {
    cachedDeviceId = await bridge.getDeviceId()
    return cachedDeviceId
  }
  // 非 Electron（浏览器里跑 renderer）：用 localStorage 保持同一浏览器内稳定。
  let id = localStorage.getItem(DEVICE_STORAGE_KEY)
  if (!id) {
    id = crypto.randomUUID()
    localStorage.setItem(DEVICE_STORAGE_KEY, id)
  }
  cachedDeviceId = id
  return id
}

async function deviceHeaders(): Promise<Record<string, string>> {
  return { 'X-Device-Id': await getDeviceId() }
}

/** GET /api/plugins/catalog?type=skill|agent|mcp */
export async function getPluginCatalog(type: PluginType): Promise<PluginCatalogItem[]> {
  return apiGet<PluginCatalogItem[]>(
    `${API_BASE_URL}/plugins/catalog?type=${encodeURIComponent(type)}`
  )
}

/** GET /api/plugins/{id} —— 目录字段 + 安装所需的 manifest（下载地址 / 启动命令）。 */
export async function getPluginDetail(pluginId: string): Promise<PluginDetail> {
  return apiGet<PluginDetail>(
    `${API_BASE_URL}/plugins/${encodeURIComponent(pluginId)}`
  )
}

/** GET /api/plugins/installed —— 当前用户在当前设备上已安装的插件。 */
export async function getInstalledPlugins(): Promise<PluginInstallItem[]> {
  return apiGet<PluginInstallItem[]>(`${API_BASE_URL}/plugins/installed`, {
    headers: await deviceHeaders()
  })
}

/** POST /api/plugins/{id}/install —— 幂等安装。 */
export async function installPlugin(pluginId: string): Promise<PluginInstallItem> {
  return apiPost<PluginInstallItem>(
    `${API_BASE_URL}/plugins/${encodeURIComponent(pluginId)}/install`,
    undefined,
    { headers: await deviceHeaders() }
  )
}

/** DELETE /api/plugins/{id}/install —— 软删除卸载（幂等）。 */
export async function uninstallPlugin(pluginId: string): Promise<void> {
  return apiDelete<void>(
    `${API_BASE_URL}/plugins/${encodeURIComponent(pluginId)}/install`,
    { headers: await deviceHeaders() }
  )
}

/** 当前账号已添加的第三方市场源（P4）。 */
export interface MarketSourceItem {
  id: number
  url: string
  host: string
  owner: string
  entryCount: number
  createdAt: string | null
}

/** 移除市场后需要在客户端清理本机文件的条目。 */
export interface RemovedMarketEntry {
  pluginId: string
  name: string
  kind: PluginType
}

/** GET /api/plugins/markets */
export async function getMarketSources(): Promise<MarketSourceItem[]> {
  return apiGet<MarketSourceItem[]>(`${API_BASE_URL}/plugins/markets`)
}

/** POST /api/plugins/markets —— 服务端拉取并校验索引后保存快照。 */
export async function addMarketSource(url: string): Promise<MarketSourceItem> {
  return apiPost<MarketSourceItem>(`${API_BASE_URL}/plugins/markets`, { url })
}

/** DELETE /api/plugins/markets/{id} —— 返回需要清理的本机安装条目。 */
export async function removeMarketSource(
  id: number
): Promise<{ removed: RemovedMarketEntry[] }> {
  return apiDelete<{ removed: RemovedMarketEntry[] }>(
    `${API_BASE_URL}/plugins/markets/${encodeURIComponent(String(id))}`
  )
}
