import { app, ipcMain } from 'electron'
import { mkdir, rm } from 'fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { getDeviceId } from '../deviceId'
import { installPlugin, uninstallPlugin } from '../plugins/installer'
import { scanAgentsDir } from '../plugins/agents'
import {
  downloadNapcatInstaller,
  finishNapcatSetup,
  napcatStatus,
  openNapcatWebui,
  runNapcatInstaller,
  startNapcat
} from '../napcat'
import type { AgentDefinition, PluginInstallResult, PluginManifest } from '../../shared/types'

/**
 * 插件隔离目录：<userData>/market/<user_id>/<device_id>/
 *
 * <p>三层隔离的来源：</p>
 * <ul>
 *   <li>userData 本身按 Windows 用户隔离；</li>
 *   <li>user_id 让同一台电脑上的不同 Nova 账号互不可见；</li>
 *   <li>device_id 防止 %APPDATA% 在域环境漫游时把 A 机器的插件带到 B 机器。</li>
 * </ul>
 *
 * <p>本阶段只建空目录（安装关系已落库，文件下载下一阶段接）。</p>
 */
const PLUGIN_ID_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/
const VERSION_RE = /^[A-Za-z0-9._-]{1,32}$/

interface PluginDirResult {
  ok: boolean
  path?: string
  error?: string
}

function marketRoot(userId: unknown): string {
  if (typeof userId !== 'number' || !Number.isInteger(userId) || userId <= 0) {
    throw new Error('用户标识非法')
  }
  return join(app.getPath('userData'), 'market', String(userId), getDeviceId())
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
    const root = marketRoot(userId)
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
    const root = marketRoot(userId)
    const dir = resolve(root, pluginId)
    ensureInside(root, dir)
    await rm(dir, { recursive: true, force: true })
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
    const agents = await scanAgentsDir(join(marketRoot(userId), 'agents'))
    return { ok: true, agents }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export function registerPluginHandlers(): void {
  ipcMain.handle('plugins:prepare-install', handlePrepareInstall)
  ipcMain.handle('plugins:remove-install', handleRemoveInstall)
  ipcMain.handle('plugins:scan-agents', handleScanAgents)
  ipcMain.handle('plugins:get-device-id', () => getDeviceId())

  // QQ（OneBot/NapCat）一键接入：下载安装器 → 运行安装 → 启动 → 扫码 → 写配置。
  ipcMain.handle('napcat:status', () => napcatStatus())
  ipcMain.handle('napcat:download', () => downloadNapcatInstaller())
  ipcMain.handle('napcat:run-installer', () => runNapcatInstaller())
  ipcMain.handle('napcat:start', () => startNapcat())
  ipcMain.handle('napcat:open-webui', () => openNapcatWebui())
  ipcMain.handle(
    'napcat:finish',
    (_event, input?: { token?: string; httpPort?: number; wsPort?: number }) =>
      finishNapcatSetup(input ?? {})
  )

  // 真正的安装/卸载：下载 → 校验 → 落盘 → 注册到加载器。
  // 入参是一个对象而不是长参数列表，后续加字段（进度回调、镜像源）不必改通道。
  ipcMain.handle(
    'plugins:install',
    (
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
        return Promise.resolve({ ok: false, error: '安装参数非法' })
      }
      return installPlugin(
        payload.userId,
        payload.pluginId,
        typeof payload.version === 'string' ? payload.version : '0.0.0',
        payload.name,
        payload.manifest as PluginManifest
      )
    }
  )

  ipcMain.handle(
    'plugins:uninstall',
    (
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
        return Promise.resolve({ ok: false, error: '卸载参数非法' })
      }
      const kind =
        payload.kind === 'skill' || payload.kind === 'agent' || payload.kind === 'mcp'
          ? payload.kind
          : undefined
      return uninstallPlugin(payload.userId, payload.pluginId, payload.name, kind)
    }
  )
}
