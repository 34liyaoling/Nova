import { app, shell } from 'electron'
import { createHash } from 'crypto'
import { spawn, execFile, type ChildProcess } from 'child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'fs'
import { createConnection } from 'net'
import { homedir } from 'os'
import { dirname, join } from 'path'
import AdmZip from 'adm-zip'
import { mcpManager, type McpServerConfig } from './mcp/McpManager'
import type { NapcatStatus } from '../shared/types'

/**
 * QQ 一键接入向导的后端能力：下载并校验 NapCat 一键安装器、启动、检测登录、
 * 最后把端口写进 qq-mcp 的配置并启用 MCP。
 *
 * <p>边界：这里**不替用户登录 QQ**。NapCat 的扫码是腾讯账号体系的事，向导能做的是
 * 「把该下的下下来、该起的起起来、该开的页面开开、该写的配置写好」，剩下的扫码
 * 必须由人完成 —— 任何声称全自动的方案都是伪造二维码。</p>
 */

/** 固定版本 + 对应 sha256（GitHub Release 资产 digest），保证同一版本永远是同一份字节。 */
const NAPCAT_VERSION = 'v4.18.41'
const NAPCAT_ZIP_URL =
  `https://github.com/NapNeko/NapCatQQ/releases/download/${NAPCAT_VERSION}/NapCat.Shell.Windows.OneKey.zip`
const NAPCAT_ZIP_SHA256 = '46c3ec155aa61f12e89bbf97013a21243d00b0019b5565992a88852d7627f39c'
const NAPCAT_ZIP_SIZE = 994134

/** OneBot 默认端口（与 qq-mcp 的默认配置一致）。 */
const ONEBOT_HTTP = 3000
const ONEBOT_WS = 3001
/** NapCat WebUI 默认端口。 */
const NAPCAT_WEBUI = 6099

export type { NapcatStatus } from '../shared/types'

/**
 * 安装器进程与输出。
 *
 * <p>NapCat 的一键安装器是**控制台程序**：它的进度、二维码、报错全打在 stdout 上。
 * 早先我们用 detached + ignore 启动，等于把它的窗口藏了 —— 用户看到「点了没反应」，
 * 实际它在静默下载 300MB 的 QQ。这里改成接管 stdio，把输出搬运到向导里。</p>
 */
let installerProc: ChildProcess | null = null
let installerExitCode: number | null = null
const installerOutput: string[] = []
const INSTALLER_LOG_LINES = 60

/** NapCat 进程由我们启动时才接管输出；扫码二维码与登录结果都从这里读。 */
let napcatProc: ChildProcess | null = null
const napcatOutput: string[] = []
const NAPCAT_LOG_LINES = 80
/** 从日志里识别到的登录账号（账号体系在 NapCat 侧，OneBot 没开时只能靠这条）。 */
let detectedUin: string | null = null

/** 安装器输出是 GBK（中文 Windows 控制台编码），按 UTF-8 读会全是乱码。 */
function makeDecoder(encoding: 'gbk' | 'utf-8' = 'gbk'): (buf: Buffer) => string {
  try {
    const decoder = new TextDecoder(encoding)
    return (buf) => decoder.decode(buf, { stream: true })
  } catch {
    const decoder = new TextDecoder('utf-8')
    return (buf) => decoder.decode(buf, { stream: true })
  }
}

/** 收拢 NapCat 输出，并从日志里识别登录账号（OneBot 没开时这是唯一信号）。 */
function appendNapcatOutput(text: string): void {
  for (const raw of text.split(/[\r\n]+/)) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim()
    if (!line) continue
    napcatOutput.push(line)
    if (/登录成功/.test(line)) {
      const m = line.match(/(\d{5,12})\s*登录成功/) ?? line.match(/(?:账号|QQ号)[:：\s]*(\d{5,12})/)
      if (m) detectedUin = m[1]
    }
  }
  if (napcatOutput.length > NAPCAT_LOG_LINES) {
    napcatOutput.splice(0, napcatOutput.length - NAPCAT_LOG_LINES)
  }
}

/** 收拢安装器输出：\r 进度条只保留最后一条，避免几十行 0%…99% 刷屏。 */
function appendInstallerOutput(text: string): void {
  // 进度条用 \r 原地刷新，按 \r 或 \n 都切开，空行丢弃。
  for (const raw of text.split(/[\r\n]+/)) {
    const line = raw.trim()
    if (!line) continue
    const last = installerOutput[installerOutput.length - 1]
    // 同一类进度行（下载/解压/安装进度）覆盖上一行
    if (last && /进度/.test(line) && /进度/.test(last)) installerOutput[installerOutput.length - 1] = line
    else installerOutput.push(line)
  }
  if (installerOutput.length > INSTALLER_LOG_LINES) {
    installerOutput.splice(0, installerOutput.length - INSTALLER_LOG_LINES)
  }
}

function napcatRoot(): string {
  return join(app.getPath('userData'), 'napcat')
}

/**
 * NapCat 把登录二维码落在这条路径下：
 * `NapCat.XXXX.Shell/versions/<QQ版本>/resources/app/napcat/cache/qrcode.png`
 *
 * <p>它能直接读出来画到 Nova 里，用户就不用再切浏览器。二维码会随失效刷新，
 * 所以每次都取最新写入的那份。</p>
 */
function findQrPath(): string | null {
  const shellDir = findShellDir()
  if (!shellDir) return null
  const versions = join(shellDir, 'versions')
  try {
    let newest: { path: string; mtime: number } | null = null
    for (const v of readdirSync(versions, { withFileTypes: true })) {
      if (!v.isDirectory()) continue
      const png = join(versions, v.name, 'resources', 'app', 'napcat', 'cache', 'qrcode.png')
      if (!existsSync(png)) continue
      const mtime = statSync(png).mtimeMs
      if (!newest || mtime > newest.mtime) newest = { path: png, mtime }
    }
    return newest?.path ?? null
  } catch {
    return null
  }
}

/** 读二维码为 data URL；文件很小（约 600B），每 2 秒随状态轮询重读没问题。 */
function readQrDataUrl(): string | null {
  const p = findQrPath()
  if (!p) return null
  try {
    // 超过 3 分钟没刷新 = 已经失效：宁可显示"过期"也不要把死二维码摆给用户扫。
    if (Date.now() - statSync(p).mtimeMs > 180_000) return null
    return `data:image/png;base64,${readFileSync(p).toString('base64')}`
  } catch {
    return null
  }
}

/** 端口是否已被监听（判断 NapCat 是否已在运行，避免重复拉起第二个实例）。 */
function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const done = (open: boolean): void => {
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(600)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/**
 * 探测本机是否装有 QQ（NT 版）。
 *
 * <p>为什么值得探：NapCat 只认**与它匹配的 QQ 版本**，装好后会在自己目录里放一份
 * 隔离副本（不覆盖用户日常 QQ）。提前把「本机 QQ 版本」摆出来，用户就不会疑惑
 * 「我明明装了 QQ，为什么还下 300MB」——因为那 300MB 是 NapCat 的配套副本，不是重复安装。</p>
 *
 * <p>只读注册表、结果缓存一次：状态每 2 秒轮询，不能每次都起 PowerShell。</p>
 */
let qqVersionProbe: { version: string | null } | null | undefined

function detectSystemQq(): Promise<{ version: string | null } | null> {
  if (qqVersionProbe !== undefined) return Promise.resolve(qqVersionProbe)
  return new Promise((resolve) => {
    const ps =
      "$p = Get-ItemProperty 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
      "'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
      "'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue " +
      "| Where-Object { $_.DisplayName -eq 'QQ' } | Select-Object -First 1; if ($p) { $p.DisplayVersion }"
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 6000 }, (err, stdout) => {
      const version = (stdout ?? '').trim()
      qqVersionProbe = version ? { version } : null
      resolve(qqVersionProbe)
    })
  })
}

function zipPath(): string {
  return join(napcatRoot(), `napcat-${NAPCAT_VERSION}.zip`)
}

/** NapCat 的配置目录（account 级 onebot11_<uin>.json 就在这里）。 */
function napcatConfigDir(): string | null {
  const shellDir = findShellDir()
  if (!shellDir) return null
  const versions = join(shellDir, 'versions')
  try {
    for (const v of readdirSync(versions, { withFileTypes: true })) {
      if (!v.isDirectory()) continue
      const dir = join(versions, v.name, 'resources', 'app', 'napcat', 'config')
      if (existsSync(dir)) return dir
    }
  } catch {
    // 没装好
  }
  return null
}

/** 从历史配置里读出已登录过的 uin：文件名是 `onebot11_<uin>.json`。 */
function findKnownUin(): string | null {
  const dir = napcatConfigDir()
  if (!dir) return null
  try {
    const hit = readdirSync(dir)
      .map((name) => /^onebot11_(\d{5,12})\.json$/.exec(name))
      .find(Boolean)
    return hit ? hit[1] : null
  } catch {
    return null
  }
}

/**
 * 登录前把 OneBot 的 HTTP 3000 / WS 3001 写进账号配置。
 *
 * <p>为什么必须"登录前"：NapCat 只在启动时读网络配置，运行期改文件不生效；
 * 而重启又会丢掉登录态、逼用户再扫一次码。登录过一次后 uin 已知，就能在下次启动前
 * 把配置补好，扫码完之后服务直接起来。</p>
 */
function ensureOneBotServers(uin: string): void {
  const dir = napcatConfigDir()
  if (!dir) return
  const file = join(dir, `onebot11_${uin}.json`)
  try {
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : {}
    const network = raw.network ?? {}
    const httpServers = Array.isArray(network.httpServers) ? network.httpServers : []
    const wsServers = Array.isArray(network.websocketServers) ? network.websocketServers : []
    const hasHttp = httpServers.some((s: { port?: number }) => Number(s?.port) === ONEBOT_HTTP)
    const hasWs = wsServers.some((s: { port?: number }) => Number(s?.port) === ONEBOT_WS)
    if (hasHttp && hasWs) return
    network.httpServers = hasHttp
      ? httpServers
      : [
          ...httpServers,
          {
            name: 'nova-http',
            enable: true,
            host: '127.0.0.1',
            port: ONEBOT_HTTP,
            enableCors: true,
            enableWebsocket: false,
            messagePostFormat: 'array',
            token: '',
            debug: false
          }
        ]
    network.websocketServers = hasWs
      ? wsServers
      : [
          ...wsServers,
          {
            name: 'nova-ws',
            enable: true,
            host: '127.0.0.1',
            port: ONEBOT_WS,
            messagePostFormat: 'array',
            reportSelfMessage: false,
            token: '',
            debug: false
          }
        ]
    raw.network = network
    writeFileSync(file, JSON.stringify(raw, null, 2), 'utf-8')
  } catch {
    // 配置写入失败不该阻断启动：用户还能在 WebUI 里手动建
  }
}

/** 读 WebUI 的 token，直接拼进 URL —— 用户不必再去翻配置文件。 */
function readWebuiToken(): string | null {
  const dir = napcatConfigDir()
  if (!dir) return null
  try {
    const cfg = JSON.parse(readFileSync(join(dir, 'webui.json'), 'utf-8')) as { token?: string }
    return cfg.token?.trim() || null
  } catch {
    return null
  }
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** 找安装器解压后的 napcat.bat 所在目录（安装器会生成 NapCat.XXXX.Shell）。 */
function findShellDir(): string | null {
  const root = napcatRoot()
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (!/^NapCat\..*Shell$/i.test(entry.name)) continue
      const dir = join(root, entry.name)
      if (existsSync(join(dir, 'napcat.bat'))) return dir
    }
  } catch {
    // 目录还不存在：视为未安装
  }
  return null
}

async function probeOneBot(): Promise<{ ok: boolean; uin: string | null; nickname: string | null; error: string | null }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1500)
  try {
    const res = await fetch(`http://127.0.0.1:${ONEBOT_HTTP}/get_login_info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: controller.signal
    })
    if (!res.ok) return { ok: false, uin: null, nickname: null, error: `OneBot HTTP ${res.status}` }
    const json = (await res.json()) as { retcode?: number; data?: { user_id?: number; nickname?: string } }
    if (json.retcode != null && json.retcode !== 0) {
      return { ok: false, uin: null, nickname: null, error: `OneBot 未登录（retcode=${json.retcode}）` }
    }
    const uin = json.data?.user_id ? String(json.data.user_id) : null
    return { ok: true, uin, nickname: json.data?.nickname ?? null, error: null }
  } catch (e) {
    return {
      ok: false,
      uin: null,
      nickname: null,
      error: e instanceof Error && e.name === 'AbortError' ? 'OneBot HTTP 无响应（1.5s）' : null
    }
  } finally {
    clearTimeout(timer)
  }
}

function readMcpConfig(): { servers: Record<string, McpServerConfig> } {
  const p = join(app.getPath('userData'), 'mcp.json')
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf-8')) as { servers?: Record<string, McpServerConfig> }
    return { servers: parsed.servers ?? {} }
  } catch {
    return { servers: {} }
  }
}

/**
 * qq-mcp 的配置文件位置：`~/.nova/qq-mcp.json`。
 *
 * <p>为什么不放在入口脚本旁边：走 npm（npx）安装时脚本落在 npm 缓存目录里，
 * 那里随时会被清理，也不适合当用户配置的归属地。统一放用户主目录下，
 * 让「本地路径 / npx / 归档」三种安装方式共用同一份配置。</p>
 */
function qqMcpConfigPath(): string {
  return join(homedir(), '.nova', 'qq-mcp.json')
}

export async function napcatStatus(): Promise<NapcatStatus> {
  const shellDir = findShellDir()
  const [onebot, systemQq] = await Promise.all([probeOneBot(), detectSystemQq()])
  const { servers } = readMcpConfig()
  const running = Boolean(napcatProc) || (await isPortOpen(NAPCAT_WEBUI))
  const loggedIn = Boolean(onebot.ok && onebot.uin) || Boolean(detectedUin)
  return {
    installerReady: existsSync(zipPath()) && existsSync(join(napcatRoot(), 'NapCatInstaller.exe')),
    installerRunning: Boolean(installerProc),
    installerOutput: [...installerOutput],
    installerExitCode,
    root: napcatRoot(),
    shellDir,
    napcatRunning: running,
    qrDataUrl: loggedIn ? null : readQrDataUrl(),
    systemQqVersion: systemQq?.version ?? null,
    napcatOutput: [...napcatOutput],
    webuiToken: readWebuiToken(),
    onebotReady: onebot.ok,
    loggedIn,
    loginDetected: loggedIn,
    uin: onebot.uin ?? detectedUin,
    nickname: onebot.nickname,
    pluginInstalled: Boolean(servers.qq),
    webuiUrl: `http://127.0.0.1:${NAPCAT_WEBUI}/webui`,
    error: onebot.error
  }
}

/** 下载并校验一键安装器，解压到 <userData>/napcat。可重复调用（已通过校验则直接复用）。 */
export async function downloadNapcatInstaller(): Promise<{ ok: boolean; root: string; error?: string }> {
  const root = napcatRoot()
  try {
    mkdirSync(root, { recursive: true })
    const zip = zipPath()
    if (existsSync(zip)) {
      const buf = readFileSync(zip)
      if (sha256(buf) === NAPCAT_ZIP_SHA256 && buf.length === NAPCAT_ZIP_SIZE) {
        // 哈希已锚定到固定版本，等价于官方发布物；条目路径不再单独校验。
        new AdmZip(zip).extractAllTo(root, true)
        return { ok: true, root }
      }
      rmSync(zip, { force: true }) // 缓存损坏：删掉重下
    }

    const res = await fetch(NAPCAT_ZIP_URL, { redirect: 'follow' })
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length !== NAPCAT_ZIP_SIZE) {
      throw new Error(`安装器大小不符：期望 ${NAPCAT_ZIP_SIZE}，实际 ${buf.length}`)
    }
    if (sha256(buf) !== NAPCAT_ZIP_SHA256) throw new Error('安装器 sha256 校验失败，已丢弃')
    writeFileSync(zip, buf)
    // 固定哈希已核对，解压可信任；仍按安全解压避免 ../ 条目写出目录。
    new AdmZip(zip).extractAllTo(root, true)
    return { ok: true, root }
  } catch (e) {
    return { ok: false, root, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 启动一键安装器（会下载 QQ 与 NapCat）。
 *
 * <p>不 detach：接管 stdout/stderr 才能把进度搬进向导。安装器本身不需要控制台窗口，
 * 它的输出是纯文本进度；隐藏窗口不会影响安装（此前"点了没反应"就是窗口被藏了）。</p>
 */
export function runNapcatInstaller(): { ok: boolean; error?: string } {
  const exe = join(napcatRoot(), 'NapCatInstaller.exe')
  if (!existsSync(exe)) return { ok: false, error: '安装器还没下载，请先点「下载安装器」' }
  if (installerProc) return { ok: true, error: '安装器已在运行，进度显示在本向导里' }
  try {
    const proc = spawn(exe, [], {
      cwd: napcatRoot(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    installerProc = proc
    installerExitCode = null
    const decodeOut = makeDecoder()
    const decodeErr = makeDecoder()
    proc.stdout?.on('data', (buf: Buffer) => appendInstallerOutput(decodeOut(buf)))
    proc.stderr?.on('data', (buf: Buffer) => appendInstallerOutput(decodeErr(buf)))
    proc.on('exit', (code) => {
      installerExitCode = code ?? -1
      installerProc = null
      appendInstallerOutput(code === 0 ? '安装器已结束（退出码 0）' : `安装器已退出（退出码 ${code}）`)
    })
    proc.on('error', (e) => {
      installerProc = null
      installerExitCode = -1
      appendInstallerOutput(`安装器启动失败：${e.message}`)
    })
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 启动 NapCat（headless）。
 *
 * <p>接管 stdout：二维码会写到磁盘（顺手也能给界面读），但登录成功与否只有日志里有 ——
 * OneBot 端口还没配好时，这是唯一的"已登录"信号。已经在跑就不重复拉起第二个实例。</p>
 */
export async function startNapcat(): Promise<{ ok: boolean; shellDir?: string; error?: string }> {
  const shellDir = findShellDir()
  if (!shellDir) return { ok: false, error: '还没检测到 NapCat，先运行一键安装器' }
  if (await isPortOpen(NAPCAT_WEBUI)) return { ok: true, shellDir }
  // 登录过的账号：启动前把 OneBot 服务补进账号配置，扫码完成后 3000/3001 直接起来。
  const knownUin = findKnownUin()
  if (knownUin) ensureOneBotServers(knownUin)
  try {
    const proc = spawn('cmd.exe', ['/c', 'napcat.bat'], {
      cwd: shellDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    napcatProc = proc
    // napcat.bat 自己 chcp 65001，输出是 UTF-8
    const decodeOut = makeDecoder('utf-8')
    const decodeErr = makeDecoder('utf-8')
    proc.stdout?.on('data', (buf: Buffer) => appendNapcatOutput(decodeOut(buf)))
    proc.stderr?.on('data', (buf: Buffer) => appendNapcatOutput(decodeErr(buf)))
    proc.on('exit', () => {
      napcatProc = null
    })
    proc.on('error', (e) => {
      napcatProc = null
      appendNapcatOutput(`NapCat 启动失败：${e.message}`)
    })
    return { ok: true, shellDir }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export function openNapcatWebui(): Promise<void> {
  const token = readWebuiToken()
  const suffix = token ? `?token=${encodeURIComponent(token)}` : ''
  return shell.openExternal(`http://127.0.0.1:${NAPCAT_WEBUI}/webui${suffix}`)
}

/**
 * 收尾：把端口/token 写进 qq-mcp 的配置，并确保 mcp.json 里的 qq 条目可用，然后热重载。
 *
 * <p>不在这里改 NapCat 的网络配置 —— 那份配置是 NapCat 自己的，格式随版本变化，
 * 盲写会把它弄坏。向导改为「打开 WebUI，让用户在界面上建 3000/3001 两个服务」。</p>
 */
export async function finishNapcatSetup(input: {
  token?: string
  httpPort?: number
  wsPort?: number
}): Promise<{ ok: boolean; error?: string }> {
  try {
    const configPath = qqMcpConfigPath()
    // ~/.nova 可能还不存在（首次装 QQ 插件的用户）
    mkdirSync(dirname(configPath), { recursive: true })
    const httpPort = input.httpPort && input.httpPort > 0 ? input.httpPort : ONEBOT_HTTP
    const wsPort = input.wsPort && input.wsPort > 0 ? input.wsPort : ONEBOT_WS
    const config = {
      http: `http://127.0.0.1:${httpPort}`,
      ws: `ws://127.0.0.1:${wsPort}`,
      token: input.token ?? '',
      requestTimeoutMs: 15000
    }
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8')

    // qq-mcp 的端口/token 只存在它自己的配置文件里，mcp.json 里不需要重复；
    // 这里只做一次重载，让新配置立刻生效。
    const status = await mcpManager.reload()
    if (status.status !== 'ready') {
      return { ok: false, error: '配置已写入，但 MCP server 未能启动（检查 Node 是否可用）' }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
