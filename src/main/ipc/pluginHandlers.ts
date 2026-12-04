import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { ipcMain } from 'electron'
import { mkdir, rm } from 'fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { getDeviceId } from '../deviceId'
import { installedPluginsFile, legacyPluginRoot, pluginRoot } from '../paths/novaPaths'
import type { TenantContext } from '../paths/novaPathRules'
import { installPlugin, uninstallPlugin } from '../plugins/installer'
import { readInstalledIndex, selectEntriesNotInDb, syncInstalledWithDb } from '../plugins/installIndex'
import { scanAgentsDir } from '../plugins/agents'
import type { AgentDefinition, PluginInstallResult, PluginManifest } from '../../shared/types'

/**
 * 插件隔离目录：`~/.nova/plugins/<user_id>/<device_id>/`
 *
 * <p>三层隔离的来源：</p>
 * <ul>
 *   <li>用户 home 本身按 Windows 用户隔离；</li>
 *   <li>user_id 让同一台电脑上的不同 Nova 账号互不可见；</li>
 *   <li>device_id 防止机器间搬运数据时把 A 机器的插件带到 B 机器。</li>
 * </ul>
 *
 * <p>路径一律经 `novaPaths`，本文件不再自己拼。</p>
 */
const PLUGIN_ID_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/
const VERSION_RE = /^[A-Za-z0-9._-]{1,32}$/

interface PluginDirResult {
  ok: boolean
  path?: string
  error?: string
}

/**
 * 安装任务登记表（主进程内存，按 userId 隔离）。
 *
 * <p><b>为什么要在主进程记</b>：安装是「主进程下载落盘 → 渲染层写账号库」两段，
 * 而渲染层的「正在安装」只是组件里的临时 state：切页面就没了，刷新更是连后半段
 * （写 DB）都不会执行。登记在这里以后，页面重新挂载可以问一句「这个插件还在装吗」，
 * 完成的则按本机索引把漏写的安装关系补回去。</p>
 *
 * <p>只保留 5 分钟：足够覆盖刷新/切页回来的时间窗，又不会把过期结果当成事实。</p>
 */
interface InstallTask {
  pluginId: string
  userId: number
  startedAt: number
  status: 'running' | 'done' | 'error'
  error?: string
  finishedAt?: number
}

const installTasks = new Map<string, InstallTask>()
const TASK_KEEP_MS = 5 * 60_000

const taskKey = (userId: number, pluginId: string): string => `${userId}:${pluginId}`

/** 清掉过期终态（running 永不回收：它要么被完成，要么卡在下载里等主进程退出）。 */
function pruneInstallTasks(): void {
  const now = Date.now()
  installTasks.forEach((task, key) => {
    if (task.status !== 'running' && task.finishedAt && now - task.finishedAt > TASK_KEEP_MS) {
      installTasks.delete(key)
    }
  })
}


/** 严格校验 userId 并组装租户上下文（设备标识统一由 deviceId 模块给出）。 */
function tenantOf(userId: unknown): TenantContext {
  if (typeof userId !== 'number' || !Number.isInteger(userId) || userId <= 0) {
    throw new Error('用户标识非法')
  }
  return { userId, deviceId: getDeviceId() }
}

/** 词法越界校验：target 必须落在 root 之内。 */
function ensureInside(root: string, target: string): void {
  const abs = resolve(root, target)
  const rel = relative(root, abs)
  if (rel === '' || rel === '.') return
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('路径超出插件目录范围')
  }
}

async function handlePrepareInstall(
  _event: Electron.IpcMainInvokeEvent,
  userId: unknown,
  pluginId: unknown,
  version: unknown
): Promise<PluginDirResult> {
  try {
    if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId) || pluginId.length > 64) {
      throw new Error('插件标识非法')
    }
    const ver = typeof version === 'string' && VERSION_RE.test(version) ? version : '0.0.0'
    const root = pluginRoot(tenantOf(userId))
    const dir = resolve(root, pluginId, ver)
    ensureInside(root, dir)
    await mkdir(dir, { recursive: true })
    return { ok: true, path: dir }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

async function handleRemoveInstall(
  _event: Electron.IpcMainInvokeEvent,
  userId: unknown,
  pluginId: unknown
): Promise<PluginDirResult> {
  try {
    if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId) || pluginId.length > 64) {
      throw new Error('插件标识非法')
    }
    const root = pluginRoot(tenantOf(userId))
    const dir = resolve(root, pluginId)
    ensureInside(root, dir)
    await rm(dir, { recursive: true, force: true })
    // 迁移前的旧目录同样清掉（该 IPC 供安装前准备/清理，与 uninstall 口径一致）。
    const legacyDir = resolve(legacyPluginRoot(tenantOf(userId)), pluginId)
    ensureInside(legacyPluginRoot(tenantOf(userId)), legacyDir)
    await rm(legacyDir, { recursive: true, force: true })
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 扫描本用户 × 本设备下已安装的市场专家。
 *
 * <p>服务端在正式产品中是远端服务器，读不到这里的文件；因此必须由客户端扫描
 * 并随聊天请求上送。兼容两种布局：</p>
 * <ul>
 *   <li>新布局：agents/&lt;code&gt;.md</li>
 *   <li>旧布局：agents/&lt;code&gt;/AGENT.md</li>
 * </ul>
 */
async function handleScanAgents(
  _event: Electron.IpcMainInvokeEvent,
  userId: unknown
): Promise<{ ok: boolean; agents?: AgentDefinition[]; error?: string }> {
  try {
    const t = tenantOf(userId)
    // 新布局优先；迁移前的旧目录作为只读补充（同 code 以新布局为准）。
    const byCode = new Map<string, AgentDefinition>()
    for (const agent of await scanAgentsDir(join(legacyPluginRoot(t), 'agents'))) {
      byCode.set(agent.code, agent)
    }
    for (const agent of await scanAgentsDir(join(pluginRoot(t), 'agents'))) {
      byCode.set(agent.code, agent)
    }
    return { ok: true, agents: Array.from(byCode.values()) }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export function registerPluginHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.PLUGINS_PREPARE_INSTALL, handlePrepareInstall)
  ipcMain.handle(IPC_CHANNELS.PLUGINS_REMOVE_INSTALL, handleRemoveInstall)
  ipcMain.handle(IPC_CHANNELS.PLUGINS_SCAN_AGENTS, handleScanAgents)
  ipcMain.handle(IPC_CHANNELS.PLUGINS_GET_DEVICE_ID, () => getDeviceId())

  // 以 DB 安装关系修复本机索引（C4：DB 是权威，本机 JSON 只是索引）。
  // 渲染层在拉取 /api/plugins/installed 后调用；DB 里没有的条目从索引剔除。
  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_SYNC_INDEX,
    async (
      _event,
      payload: { userId?: unknown; installed?: unknown }
    ): Promise<{ ok: boolean; removed?: string[]; error?: string }> => {
      try {
        const t = tenantOf(payload?.userId)
        if (!Array.isArray(payload?.installed)) throw new Error('安装列表非法')
        const rows: Array<{ pluginId: string; version?: string }> = []
        for (const raw of payload.installed.slice(0, 500)) {
          if (!raw || typeof raw !== 'object') continue
          const row = raw as { pluginId?: unknown; version?: unknown }
          if (typeof row.pluginId !== 'string' || !PLUGIN_ID_RE.test(row.pluginId)) continue
          rows.push({
            pluginId: row.pluginId,
            ...(typeof row.version === 'string' && row.version ? { version: row.version } : {})
          })
        }
        const result = await syncInstalledWithDb(installedPluginsFile(t), rows)
        return { ok: true, removed: result.removed }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )

  // 跨设备一致性：DB 已卸载、但本机仍有安装记录的条目 → 走卸载清理本机文件。
  // 只处理「本机索引里记录过」的条目，绝不凭 DB 列表去猜目录名。
  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_RECONCILE_LOCAL,
    async (
      _event,
      payload: { userId?: unknown; installed?: unknown }
    ): Promise<{ ok: boolean; removed?: string[]; error?: string }> => {
      try {
        const t = tenantOf(payload?.userId)
        if (!Array.isArray(payload?.installed)) throw new Error('安装列表非法')
        const activeIds: string[] = []
        for (const id of payload.installed.slice(0, 500)) {
          if (typeof id === 'string' && PLUGIN_ID_RE.test(id)) activeIds.push(id)
        }
        const index = await readInstalledIndex(installedPluginsFile(t))
        const stale = selectEntriesNotInDb(index, activeIds)
        const removed: string[] = []
        for (const entry of stale) {
          const result = await uninstallPlugin(t.userId, entry.pluginId, entry.name, entry.kind)
          if (result.ok) removed.push(entry.pluginId)
        }
        if (removed.length > 0) {
          console.info('[plugins] 已按服务端安装关系清理本机残留:', removed)
        }
        return { ok: true, removed }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )

  // 真正的安装/卸载：下载 → 校验 → 落盘 → 注册到加载器。
  // 入参是一个对象而不是长参数列表，后续加字段（进度回调、镜像源）不必改通道。
  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_INSTALL,
    async (
      _event,
      payload: {
        userId?: unknown
        pluginId?: unknown
        version?: unknown
        name?: unknown
        manifest?: unknown
      }
    ): Promise<PluginInstallResult> => {
      if (
        typeof payload?.userId !== 'number' ||
        typeof payload.pluginId !== 'string' ||
        typeof payload.name !== 'string' ||
        !payload.manifest ||
        typeof payload.manifest !== 'object'
      ) {
        return { ok: false, error: '安装参数非法' }
      }
      const userId = payload.userId
      const pluginId = payload.pluginId
      pruneInstallTasks()
      const key = taskKey(userId, pluginId)
      if (installTasks.get(key)?.status === 'running') {
        // 重复点击 / 刷新后重试：同一插件不并行装两遍（会抢同一目录与配置）。
        return { ok: false, error: '该插件正在安装中，请稍候' }
      }
      installTasks.set(key, {
        pluginId,
        userId,
        startedAt: Date.now(),
        status: 'running'
      })
      const result = await installPlugin(
        userId,
        pluginId,
        typeof payload.version === 'string' ? payload.version : '0.0.0',
        payload.name,
        payload.manifest as PluginManifest
      )
      const task = installTasks.get(key)
      if (task) {
        task.status = result.ok ? 'done' : 'error'
        task.finishedAt = Date.now()
        if (!result.ok) task.error = result.error
      }
      return result
    }
  )

  /**
   * 安装任务状态：渲染层在页面挂载（含刷新后、切页回来）时查询。
   * running → 继续显示「正在安装」并后续轮询；done/error → 结束忙碌态并对账。
   */
  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_INSTALL_STATE,
    (
      _event,
      payload: { userId?: unknown }
    ): { ok: boolean; tasks?: Array<Omit<InstallTask, 'userId'>>; error?: string } => {
      try {
        const t = tenantOf(payload?.userId)
        pruneInstallTasks()
        const tasks = Array.from(installTasks.values())
          .filter((task) => task.userId === t.userId)
          .map(({ pluginId, startedAt, status, error, finishedAt }) => ({
            pluginId,
            startedAt,
            status,
            ...(error ? { error } : {}),
            ...(finishedAt ? { finishedAt } : {})
          }))
        return { ok: true, tasks }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_UNINSTALL,
    async (
      _event,
      payload: {
        userId?: unknown
        pluginId?: unknown
        name?: unknown
        kind?: unknown
      }
    ): Promise<PluginInstallResult> => {
      if (
        typeof payload?.userId !== 'number' ||
        typeof payload.pluginId !== 'string' ||
        typeof payload.name !== 'string'
      ) {
        return { ok: false, error: '卸载参数非法' }
      }
      const kind =
        payload.kind === 'skill' || payload.kind === 'agent' || payload.kind === 'mcp'
          ? payload.kind
          : undefined
      const result = await uninstallPlugin(payload.userId, payload.pluginId, payload.name, kind)
      return result
    }
  )
}
