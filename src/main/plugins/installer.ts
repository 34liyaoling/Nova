import { app } from 'electron'
import { createHash } from 'crypto'
import { existsSync } from 'fs'
import { mkdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { isAbsolute, dirname, join, relative, resolve, sep } from 'path'
import { pluginConfigFile } from '../paths/novaPaths'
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
/**
 * 只允许 https 的归档来源。
 *
 * <p>内容完整性由清单里的 sha256 与大小双重钉死（{@link ensureArchive}），所以宿主白名单
 * 只作为"别从奇怪来源拉数据"的第二道闸：GitHub 归档 + 清单显式声明的自家 CDN。</p>
 */
const ARCHIVE_HOSTS = new Set(['codeload.github.com', 'github.com'])
/** MCP 允许的启动命令（市场条目只收这两个；本机自定义命令不走这里）。 */
const MCP_COMMANDS = new Set(['npx', 'uvx'])

const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
/** 专家 code 允许下划线/点/连字符（与后端 Tool 名、扫描器的字符集保持一致）。 */
const AGENT_CODE_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/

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

function assertHttpsArchive(url: unknown, extraHosts: string[] = []): string {
  if (typeof url !== 'string' || !url) throw new Error('缺少下载地址')
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') throw new Error('下载地址必须是 https')
  const allowed = new Set(ARCHIVE_HOSTS)
  for (const host of extraHosts) allowed.add(host)
  if (!allowed.has(parsed.hostname)) throw new Error(`不允许的下载域名：${parsed.hostname}`)
  return url
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  hash.update(await readFile(file))
  return hash.digest('hex')
}

/** 下载并校验归档，返回本地缓存路径；已有同哈希缓存则直接复用。 */
async function ensureArchive(manifest: PluginManifest): Promise<string> {
  const extraHosts = Array.isArray(manifest.archiveHosts) ? manifest.archiveHosts.map(String) : []
  const url = assertHttpsArchive(manifest.archiveUrl, extraHosts)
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

/**
 * 从仓库归档中抽出 manifest.path 指向的子目录，写到隔离目录下的 skills/<name>。
 *
 * <p>{@code path} 允许为空：表示**整仓即技能**（SKILL.md 在仓库根，如 video-shotcraft），
 * 此时由 {@link extractSubdir} 去掉归档自带的第一层根目录后原样落盘。</p>
 */
async function installSkill(
  userId: number,
  name: string,
  manifest: PluginManifest
): Promise<PluginInstallResult> {
  if (!SKILL_NAME_RE.test(name)) throw new Error('技能名非法')
  const archivePath = await ensureArchive(manifest)
  const subPath = String(manifest.path ?? '').replace(/^\/+|\/+$/g, '')
  if (subPath.split('/').some((seg) => seg === '..')) throw new Error('技能路径非法')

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

/** 专家安装索引：pluginId → 实际落盘的 code，供卸载精确清理（避免留下孤儿定义）。 */
const AGENT_INDEX_FILE = '.installed.json'

async function readAgentIndex(agentsDir: string): Promise<Record<string, string>> {
  try {
    const raw = JSON.parse(await readFile(join(agentsDir, AGENT_INDEX_FILE), 'utf-8'))
    return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {}
  } catch {
    return {}
  }
}

async function writeAgentIndex(agentsDir: string, index: Record<string, string>): Promise<void> {
  await writeFile(join(agentsDir, AGENT_INDEX_FILE), JSON.stringify(index, null, 2), 'utf-8')
}

/** 专家：把定义落成 agents/&lt;code&gt;.md（与 Trae/Claude Code 的 subagent 文件布局一致）。 */
async function installAgent(
  userId: number,
  pluginId: string,
  code: string,
  manifest: PluginManifest
): Promise<PluginInstallResult> {
  if (!AGENT_CODE_RE.test(code) || code.length > 64) throw new Error('专家 code 非法')
  const content = String(manifest.content ?? '')
  if (!content) throw new Error('清单缺少专家定义')
  const agentsDir = join(marketRoot(userId), 'agents')
  await mkdir(agentsDir, { recursive: true })
  const front = [
    '---',
    `name: ${manifest.name ?? code}`,
    `description: ${String(manifest.description ?? '').replace(/\s+/g, ' ')}`,
    ...(manifest.model ? [`model: ${manifest.model}`] : []),
    ...(Array.isArray(manifest.tools) && manifest.tools.length > 0
      ? [`tools: ${manifest.tools.map(String).join(', ')}`]
      : []),
    '---',
    '',
    content
  ].join('\n')
  const file = join(agentsDir, `${code}.md`)
  await writeFile(file, front, 'utf-8')
  const index = await readAgentIndex(agentsDir)
  index[pluginId] = code
  await writeAgentIndex(agentsDir, index)
  return { ok: true, path: file }
}

/** MCP：把 server 配置合并进 mcp.json，然后热重载 MCP 管理器。 */
async function installMcp(
  userId: number,
  serverName: string,
  manifest: PluginManifest
): Promise<PluginInstallResult> {
  if (!SKILL_NAME_RE.test(serverName)) throw new Error('MCP server 名非法')
  let command = String(manifest.command ?? '')
  let args = Array.isArray(manifest.args) ? manifest.args.map(String) : []
  let installDir: string | null = null

  if (manifest.archiveUrl) {
    // 自有分发通道：归档 → 校验 → 解压到 market/<uid>/<device>/mcp/<name>，再用 node 跑 entry。
    // 与技能同构（同一套 sha256 + 安全解压），好处是完全可控、可灰度、可下架。
    const subPath = String(manifest.path ?? '').replace(/^\/+|\/+$/g, '')
    if (!subPath || subPath.includes('..')) throw new Error('MCP 归档缺少合法的子目录')
    const archivePath = await ensureArchive(manifest)
    const mcpRoot = join(marketRoot(userId), 'mcp')
    const target = ensureInside(mcpRoot, serverName)
    const temp = join(mcpRoot, `.${serverName}.tmp-${Date.now()}`)
    await mkdir(temp, { recursive: true })
    try {
      const written = extractSubdir(archivePath, subPath, temp)
      if (written === 0) throw new Error(`归档里找不到目录：${subPath}`)
      await rm(target, { recursive: true, force: true })
      await rename(temp, target)
    } catch (e) {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined)
      throw e
    }
    const entry = ensureInside(target, String(manifest.entry ?? 'src/index.mjs'))
    if (!existsSync(entry)) throw new Error(`归档里找不到入口文件：${manifest.entry ?? 'src/index.mjs'}`)
    command = 'node'
    args = [entry]
    installDir = target
  } else {
    // npm / uvx 通道：包已经在公共仓库里，客户端只写启动命令，运行时由 npx/uvx 拉取。
    // runner=local 是给「还没发布、但要在本机走通安装流程」的本地包留的口子：
    // 只接受 node + 一个**已存在**的绝对脚本路径，别的一律拒绝，避免把市场条目
    // 变成"任意可执行文件"的投放通道。
    const localEntry =
      manifest.runner === 'local' &&
      command === 'node' &&
      args.length > 0 &&
      isAbsolute(args[0]) &&
      existsSync(args[0])
    if (!MCP_COMMANDS.has(command) && !localEntry) {
      throw new Error(`不允许的 MCP 启动命令：${command || '(空)'}`)
    }
  }

  // 配置按租户存放：同机换账号互不可见，凭据不会串号。
  const configPath = pluginConfigFile({ userId, deviceId: getDeviceId() })
  await mkdir(dirname(configPath), { recursive: true })
  let config: { servers: Record<string, McpServerConfig> }
  try {
    config = JSON.parse(await readFile(configPath, 'utf-8')) as typeof config
    if (!config?.servers || typeof config.servers !== 'object') throw new Error('bad')
  } catch {
    config = defaultConfig()
  }
  config.servers[serverName] = {
    command,
    args,
    enabled: true,
    // 只读直出与开放项必须一起写：否则装完能连上，但模型看不到工具（只剩 describe/call）。
    ...(Array.isArray(manifest.readOnlyTools)
      ? { readOnlyTools: manifest.readOnlyTools.map(String) }
      : {}),
    ...(Array.isArray(manifest.denyTools) ? { denyTools: manifest.denyTools.map(String) } : {}),
    ...(manifest.exposeReadOnlyWithoutPath ? { exposeReadOnlyWithoutPath: true } : {}),
    ...(typeof manifest.callTimeoutMs === 'number' ? { callTimeoutMs: manifest.callTimeoutMs } : {}),
    // 凭据类插件需要 env 通道：清单里只声明支持，真实值由用户装完后填写。
    ...(manifest.env && typeof manifest.env === 'object' ? { env: manifest.env } : {})
  }
  await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8')

  // 只拉起这一个 server，不做全量 reload：卸载/安装不该为无关的 server 买单
  // （一个起不来的 npx server 会把全量重载拖成几分钟）。
  const attached = await mcpManager.attach(serverName, config.servers[serverName])
  return {
    ok: true,
    path: installDir ?? configPath,
    error: attached.ok
      ? undefined
      : `配置已写入，但 server 未能启动（检查 Node / uv 是否可用）：${attached.error ?? '未知原因'}`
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
      result = await installAgent(userId, pluginId, String(manifest.code ?? pluginName), manifest)
    } else if (kind === 'mcp') {
      result = await installMcp(userId, pluginName, manifest)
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
    if (kind === 'agent') {
      const agentsDir = join(root, 'agents')
      // 优先按安装索引精确清理（code 可能与目录名 / 展示名不同）。
      const index = await readAgentIndex(agentsDir)
      const code = index[pluginId]
      if (code) {
        await rm(ensureInside(agentsDir, `${code}.md`), { force: true })
        await rm(ensureInside(agentsDir, code), { recursive: true, force: true })
        delete index[pluginId]
        await writeAgentIndex(agentsDir, index)
      }
      // 兜底：新旧两种布局都按名称再清一次（覆盖旧版安装留下的文件）。
      // 展示名可能是中文，只有符合 code 字符集时才按名称清。
      if (SKILL_NAME_RE.test(pluginName)) {
        await rm(ensureInside(agentsDir, `${pluginName}.md`), { force: true })
        await rm(ensureInside(agentsDir, pluginName), { recursive: true, force: true })
      }
    }
    if (kind === 'mcp') {
      const configPath = pluginConfigFile({ userId, deviceId: getDeviceId() })
      try {
        const config = JSON.parse(await readFile(configPath, 'utf-8')) as {
          servers?: Record<string, McpServerConfig>
        }
        if (config.servers && pluginName in config.servers) {
          delete config.servers[pluginName]
          await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8')
          // 只摘这一个：其余 server 的进程与工具面原样保留。
          mcpManager.detach(pluginName)
        }
      } catch {
        // 配置文件不存在/损坏：没有可移除的 server，按成功处理。
      }
      // 归档通道装下来的代码目录也要清掉，避免卸载后残留可执行脚本。
      await rm(ensureInside(join(root, 'mcp'), pluginName), { recursive: true, force: true })
    }
    await rm(ensureInside(root, pluginId), { recursive: true, force: true })
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
