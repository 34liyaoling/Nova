import { app } from 'electron'
import { createHash } from 'crypto'
import { existsSync } from 'fs'
import { mkdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { getDeviceId } from '../deviceId'
import { mcpManager, defaultConfig, type McpServerConfig } from '../mcp/McpManager'
import { extractSubdir } from './archive'
import type { PluginInstallResult, PluginManifest } from '../../shared/types'

/**
 * 插件安装器：下载 → 校验 → 解压 → 落到「用户 × 设备」隔离目录。
 *
 * <p>安装包只带这段代码与一份清单，不带任何插件内容；所有运行时依赖都由
 * 用户按需下载。技能归档缓存按 sha256 命名，多个技能复用同一份 4.3MB 归档。</p>
 */

/** 归档大小上限，防被清单里的超大文件拖死。 */
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
/** 只允许 https 的归档来源；当前只放行 GitHub 归档域名。 */
const ARCHIVE_HOSTS = new Set(['codeload.github.com', 'github.com'])
/** MCP 允许的启动命令（市场条目只收这两个；本机自定义命令不走这里）。 */
const MCP_COMMANDS = new Set(['npx', 'uvx'])

const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

function marketRoot(userId: number): string {
  return join(app.getPath('userData'), 'market', String(userId), getDeviceId())
}

function ensureInside(base: string, target: string): string {
  const abs = resolve(base, target)
  const rel = relative(base, abs)
  if (rel === '' || rel === '.') return abs
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('路径超出插件目录范围')
  }
  return abs
}

function assertHttpsArchive(url: unknown): string {
  if (typeof url !== 'string' || !url) throw new Error('缺少下载地址')
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') throw new Error('下载地址必须是 https')
  if (!ARCHIVE_HOSTS.has(parsed.hostname)) throw new Error(`不允许的下载域名：${parsed.hostname}`)
  return url
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  hash.update(await readFile(file))
  return hash.digest('hex')
}

/** 下载并校验归档，返回本地缓存路径；已有同哈希缓存则直接复用。 */
async function ensureArchive(manifest: PluginManifest): Promise<string> {
  const url = assertHttpsArchive(manifest.archiveUrl)
  const expected = String(manifest.archiveSha256 ?? '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('清单缺少合法的 sha256')
  const expectedSize = Number(manifest.archiveSize ?? 0)
  if (expectedSize > MAX_ARCHIVE_BYTES) throw new Error('归档超过大小上限')

  const cacheDir = join(app.getPath('userData'), 'market-cache')
  const cacheFile = join(cacheDir, `${expected}.zip`)
  if (existsSync(cacheFile)) {
    if ((await sha256File(cacheFile)) === expected) return cacheFile
    await rm(cacheFile, { force: true }) // 缓存损坏：丢弃重下
  }

  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > MAX_ARCHIVE_BYTES) throw new Error('归档超过大小上限')
  if (expectedSize > 0 && buf.length !== expectedSize) {
    throw new Error(`归档大小不符：期望 ${expectedSize}，实际 ${buf.length}`)
  }
  const actual = createHash('sha256').update(buf).digest('hex')
  if (actual !== expected) throw new Error('sha256 校验失败，已丢弃下载文件')

  await mkdir(cacheDir, { recursive: true })
  const part = `${cacheFile}.part`
  await writeFile(part, buf)
  await rename(part, cacheFile)
  return cacheFile
}

/** 从仓库归档中抽出 manifest.path 指向的子目录，写到隔离目录下的 skills/<name>。 */
async function installSkill(
  userId: number,
  name: string,
  manifest: PluginManifest
): Promise<PluginInstallResult> {
  if (!SKILL_NAME_RE.test(name)) throw new Error('技能名非法')
  const archivePath = await ensureArchive(manifest)
  const subPath = String(manifest.path ?? '').replace(/^\/+|\/+$/g, '')
  if (!subPath || subPath.includes('..')) throw new Error('技能路径非法')

  const root = marketRoot(userId)
  const skillsDir = join(root, 'skills')
  const target = ensureInside(skillsDir, name)
  const temp = join(skillsDir, `.${name}.tmp-${Date.now()}`)
  await mkdir(temp, { recursive: true })

  try {
    const written = extractSubdir(archivePath, subPath, temp)
    if (written === 0) throw new Error(`归档里找不到技能目录：${subPath}`)

    await rm(target, { recursive: true, force: true })
    await rename(temp, target)
    return { ok: true, path: target }
  } catch (e) {
    await rm(temp, { recursive: true, force: true }).catch(() => undefined)
    throw e
  }
}

/** 专家：把 manifest 里的定义落成 AGENT.md（执行链路见后端子代理，后续接入）。 */
async function installAgent(
  userId: number,
  code: string,
  manifest: PluginManifest
): Promise<PluginInstallResult> {
  if (!SKILL_NAME_RE.test(code)) throw new Error('专家 code 非法')
  const content = String(manifest.content ?? '')
  if (!content) throw new Error('清单缺少专家定义')
  const dir = ensureInside(join(marketRoot(userId), 'agents'), code)
  await mkdir(dir, { recursive: true })
  const front = [
    '---',
    `name: ${manifest.name ?? code}`,
    `description: ${String(manifest.description ?? '').replace(/\s+/g, ' ')}`,
    `model: ${manifest.model ?? 'deepseek'}`,
    '---',
    '',
    content
  ].join('\n')
  await writeFile(join(dir, 'AGENT.md'), front, 'utf-8')
  return { ok: true, path: dir }
}

/** MCP：把 server 配置合并进 mcp.json，然后热重载 MCP 管理器。 */
async function installMcp(serverName: string, manifest: PluginManifest): Promise<PluginInstallResult> {
  if (!SKILL_NAME_RE.test(serverName)) throw new Error('MCP server 名非法')
  const command = String(manifest.command ?? '')
  if (!MCP_COMMANDS.has(command)) throw new Error(`不允许的 MCP 启动命令：${command || '(空)'}`)
  const args = Array.isArray(manifest.args) ? manifest.args.map(String) : []

  const configPath = join(app.getPath('userData'), 'mcp.json')
  let config: { servers: Record<string, McpServerConfig> }
  try {
    config = JSON.parse(await readFile(configPath, 'utf-8')) as typeof config
    if (!config?.servers || typeof config.servers !== 'object') throw new Error('bad')
  } catch {
    config = defaultConfig()
  }
  config.servers[serverName] = { command, args, enabled: true }
  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8')

  const status = await mcpManager.reload()
  return {
    ok: true,
    path: configPath,
    error: status.status === 'ready' ? undefined : '配置已写入，但 server 未能启动（检查 Node / uv 是否可用）'
  }
}

export async function installPlugin(
  userId: number,
  pluginId: string,
  version: string,
  pluginName: string,
  manifest: PluginManifest
): Promise<PluginInstallResult> {
  try {
    if (!Number.isInteger(userId) || userId <= 0) throw new Error('用户标识非法')
    const kind = manifest.kind
    let result: PluginInstallResult
    if (kind === 'skill') {
      result = await installSkill(userId, pluginName, manifest)
    } else if (kind === 'agent') {
      result = await installAgent(userId, String(manifest.code ?? pluginName), manifest)
    } else if (kind === 'mcp') {
      result = await installMcp(pluginName, manifest)
    } else {
      throw new Error(`未知的插件类型：${String(kind)}`)
    }
    // 记录一次安装目录（技能/专家的真实落点），便于后续卸载与排查。
    if (kind !== 'mcp') {
      const stampDir = ensureInside(marketRoot(userId), join(pluginId, version))
      await mkdir(stampDir, { recursive: true })
      await writeFile(join(stampDir, '.installed'), new Date().toISOString(), 'utf-8')
    }
    return result
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function uninstallPlugin(
  userId: number,
  pluginId: string,
  pluginName: string,
  kind: PluginManifest['kind']
): Promise<PluginInstallResult> {
  try {
    const root = marketRoot(userId)
    if (kind === 'skill' && SKILL_NAME_RE.test(pluginName)) {
      await rm(ensureInside(join(root, 'skills'), pluginName), { recursive: true, force: true })
    }
    if (kind === 'agent' && SKILL_NAME_RE.test(pluginName)) {
      await rm(ensureInside(join(root, 'agents'), pluginName), { recursive: true, force: true })
    }
    if (kind === 'mcp') {
      const configPath = join(app.getPath('userData'), 'mcp.json')
      try {
        const config = JSON.parse(await readFile(configPath, 'utf-8')) as {
          servers?: Record<string, McpServerConfig>
        }
        if (config.servers && pluginName in config.servers) {
          delete config.servers[pluginName]
          await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8')
          await mcpManager.reload()
        }
      } catch {
        // 配置文件不存在/损坏：没有可移除的 server，按成功处理。
      }
    }
    await rm(ensureInside(root, pluginId), { recursive: true, force: true })
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
