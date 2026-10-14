import { app, BrowserWindow, net } from 'electron'
import { autoUpdater } from 'electron-updater'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { statfs as statfsCb } from 'node:fs/promises'
import { join } from 'node:path'
import { verify, createPublicKey, type KeyObject } from 'node:crypto'
import {
  parseUpdatePolicy,
  cmpVersion,
  type UpdatePolicy,
  type UpdateStatus
} from '../shared/update'
import { UPDATE_CHANNELS } from './ipc/updaterHandlers'
import { UPDATE_POLICY_PUBLIC_KEY } from './updatePolicyPublicKey'

// ---------------------------------------------------------------------------
// 自动更新主进程模块（设计：UPDATE_SYSTEM_DESIGN_20261013.md §4）
//
// 职责：封装 electron-updater + policy.json 策略拉取 + 状态机，对外只暴露
// initUpdater()（index.ts 在窗口创建后调用一次）与 IPC handler 注册。
//
// 关键约束（对应设计 §4.4 行为细则）：
//  - 仅打包态运行（app.isPackaged）；dev 用 forceDevUpdateConfig 联调，不 hack。
//  - allowDowngrade=false：不支持降级，回滚靠服务端替换 latest.yml（§5.2 边界）。
//  - autoDownload=false：是否下载由「强制/可选」分流决定（强制才自动下载）。
//  - 初始化必须在 app ready + 窗口创建之后：ready 前检查会让事件无监听者而静默丢失。
// ---------------------------------------------------------------------------

/** 首次检查延迟：给首屏渲染让路，不拖慢启动感知。 */
const FIRST_CHECK_DELAY_MS = 5_000
/** 缺省检查间隔 4h；policy 可下发，客户端 clamp 到 [30min, 24h]。 */
const CHECK_INTERVAL_DEFAULT_MS = 240 * 60_000
const CHECK_INTERVAL_MIN_MS = 30 * 60_000
const CHECK_INTERVAL_MAX_MS = 1440 * 60_000
/** 自动检查失败后的退避重试序列（1min / 4min / 15min），用尽后等下个定时周期。 */
const RETRY_DELAYS_MS = [60_000, 240_000, 900_000]
/** policy.json 拉取超时。 */
const POLICY_TIMEOUT_MS = 5_000
/** 下载前磁盘空间预检：剩余空间须 ≥ 安装包 ×2（下载临时占用 + 解压余量）。 */
const DISK_SPACE_FACTOR = 2

type CheckSource = 'auto' | 'manual'

/**
 * dev 联调开关（设计 §9 本地验证）：NOVA_DEV_UPDATE=1 时在未打包环境启用
 * electron-updater 的 forceDevUpdateConfig，清单指向项目根 dev-app-update.yml
 * （默认 http://127.0.0.1:8787 本地静态服务）。不设该变量 = dev 完全不启用更新。
 */
const DEV_UPDATE_ENABLED = process.env['NOVA_DEV_UPDATE'] === '1'
const canUpdate = (): boolean => app.isPackaged || DEV_UPDATE_ENABLED

interface UpdatePrefs {
  /** 「忽略此版本」的版本号（仅可选更新可忽略；强制更新不受其影响）。 */
  ignoredVersion?: string
  /** 上次公告 id（按 id 去重，展示一次）。 */
  seenAnnouncementId?: string
}

let prefs: UpdatePrefs = {}
const prefsFile = (): string => join(app.getPath('userData'), 'nova-update-prefs.json')

function loadPrefs(): void {
  try {
    const p = prefsFile()
    if (existsSync(p)) prefs = JSON.parse(readFileSync(p, 'utf-8')) as UpdatePrefs
  } catch {
    prefs = {} // 损坏即重置，更新偏好丢失无伤大雅
  }
}

function savePrefs(): void {
  try {
    writeFileSync(prefsFile(), JSON.stringify(prefs, null, 2), 'utf-8')
  } catch {
    // 只读环境等场景静默失败：忽略版本下次启动会重新提示，可接受
  }
}

// ---------------------------------------------------------------------------
// 状态机与广播
// ---------------------------------------------------------------------------

let status: UpdateStatus = { phase: 'idle' }
let policy: UpdatePolicy | null = null
/** 当前 available/downloaded 的版本是否强制（minVersion 判定结果）。 */
let mandatory = false
let checkTimer: ReturnType<typeof setTimeout> | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryCount = 0
/** electron-updater 的 error 事件不区分来源，用 currentSource 路由退避策略。 */
let currentSource: CheckSource = 'auto'
/** 防抖：checkForUpdates 进行中不重复触发。 */
let checking = false

function broadcast(next: UpdateStatus): void {
  status = next
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(UPDATE_CHANNELS.STATUS, next)
  }
}

function currentStatus(): UpdateStatus {
  return status
}

// ---------------------------------------------------------------------------
// policy.json 拉取 + Ed25519 验签
// ---------------------------------------------------------------------------

/**
 * 从 update-available 事件里推导静态源根目录：electron-updater 回传的 file.url
 * 是完整地址（feed base + 文件名），去掉文件名即 base —— 与 electron-builder.yml
 * 的 publish.url 同源，避免在代码里硬编码第二份 URL（单一事实来源）。
 */
function deriveBaseUrl(updateInfo: { files?: Array<{ url?: string }> }): string | null {
  const url = updateInfo.files?.[0]?.url
  if (!url) return null
  const idx = url.lastIndexOf('/')
  if (idx <= 0) return null
  return url.slice(0, idx + 1) // 含尾斜杠
}

/**
 * 验签 policy.json（三态结果）：
 *  - skipped：公钥未配置（一期联调），调用方以解析结果为准；
 *  - trusted：签名合法，放行；
 *  - untrusted：签名缺失/损坏/不合法 —— 调用方必须整体放弃该策略（返回 null），
 *    绝不能让攻击者通过伪造 minVersion 锁死全部用户（设计 §7.1）。
 */
type SignatureCheck = { kind: 'skipped' | 'trusted' | 'untrusted' }

async function verifyPolicySignature(body: string, baseUrl: string): Promise<SignatureCheck> {
  if (!UPDATE_POLICY_PUBLIC_KEY) {
    console.warn('[updater] policy 验签公钥未配置，跳过验签（仅限一期联调）')
    return { kind: 'skipped' }
  }
  try {
    const r = await net.fetch(`${baseUrl}policy.json.sig`, {
      signal: AbortSignal.timeout(POLICY_TIMEOUT_MS),
      headers: { 'Cache-Control': 'no-cache' }
    })
    if (!r.ok) throw new Error(`sig http ${r.status}`)
    const sig = Buffer.from(await r.text(), 'base64')
    const ok = verify(
      null,
      Buffer.from(body, 'utf-8'),
      createPublicKeyFromBase64(UPDATE_POLICY_PUBLIC_KEY),
      sig
    )
    if (!ok) {
      console.error('[updater] policy.json 验签失败，放弃本次策略')
      return { kind: 'untrusted' }
    }
    return { kind: 'trusted' }
  } catch (e: unknown) {
    console.error('[updater] policy 签名获取失败，放弃本次策略:', e)
    return { kind: 'untrusted' }
  }
}

function createPublicKeyFromBase64(b64: string): KeyObject {
  // 生成脚本（scripts/update-keys.mjs）输出 SPKI 格式公钥，这里按 DER 裸装配
  return createPublicKey({
    key: Buffer.from(b64, 'base64'),
    format: 'der',
    type: 'spki'
  })
}

async function fetchPolicy(baseUrl: string): Promise<UpdatePolicy | null> {
  try {
    const res = await net.fetch(`${baseUrl}policy.json`, {
      signal: AbortSignal.timeout(POLICY_TIMEOUT_MS),
      // 清单必须近实时：显式带 no-cache 语义，绕过可能的中间缓存（§3.5）
      headers: { 'Cache-Control': 'no-cache' }
    })
    if (!res.ok) {
      console.warn(`[updater] policy.json http ${res.status}，本次按无策略处理`)
      return null
    }
    const body = await res.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      console.warn('[updater] policy.json 非 JSON，按无策略处理')
      return null
    }
    const validated = parseUpdatePolicy(parsed)
    if (!validated) {
      console.warn('[updater] policy.json schema 不合法，按无策略处理')
      return null
    }
    const sig = await verifyPolicySignature(body, baseUrl)
    if (sig.kind === 'untrusted') return null
    return validated
  } catch (e: unknown) {
    console.warn('[updater] policy.json 拉取失败（超时/断网），按无策略处理:', e)
    return null
  }
}

// ---------------------------------------------------------------------------
// 检查 / 下载 / 安装
// ---------------------------------------------------------------------------

function scheduleNextCheck(delayMs?: number): void {
  if (checkTimer) clearTimeout(checkTimer)
  const fromPolicy = policy?.checkIntervalMinutes
  const base =
    delayMs ??
    (fromPolicy
      ? Math.min(
          CHECK_INTERVAL_MAX_MS,
          Math.max(CHECK_INTERVAL_MIN_MS, fromPolicy * 60_000)
        )
      : CHECK_INTERVAL_DEFAULT_MS)
  checkTimer = setTimeout(() => void doCheck('auto'), base)
  // 不 unref：主进程常驻，timer 挂着即可
}

/** 退避重试（仅自动检查）：1/4/15min，用尽后等下个定时周期。 */
function scheduleRetry(): void {
  if (retryCount >= RETRY_DELAYS_MS.length) {
    console.warn('[updater] 自动检查连续失败，等待下个定时周期')
    return
  }
  if (retryTimer) clearTimeout(retryTimer)
  const delay = RETRY_DELAYS_MS[retryCount]
  retryCount += 1
  retryTimer = setTimeout(() => void doCheck('auto'), delay)
}

async function checkDiskSpace(neededBytes: number): Promise<boolean> {
  try {
    const s = await statfsCb(app.getPath('userData'))
    return s.bavail * s.bsize >= neededBytes * DISK_SPACE_FACTOR
  } catch {
    return true // 查不到就放行，交给下载自身的失败处理
  }
}

async function doCheck(source: CheckSource): Promise<void> {
  if (!canUpdate() || checking) return
  currentSource = source
  checking = true
  retryCount = source === 'auto' ? retryCount : 0
  broadcast({ phase: 'checking' })
  try {
    await autoUpdater.checkForUpdates()
  } catch (e: unknown) {
    // electron-updater 会同时发 error 事件与 promise rejection；统一由事件路由，
    // 这里只兜底防止 unhandled rejection。
    console.warn('[updater] checkForUpdates promise rejection:', e)
  } finally {
    checking = false
  }
}

function handleUpdateAvailable(version: string, notes?: string): void {
  // 强制线判定：当前版本 < policy.minVersion → 强制（§4.3）。无策略 = 永不强推。
  mandatory = policy ? cmpVersion(app.getVersion(), policy.minVersion) < 0 : false

  if (policy?.maintenance) {
    console.warn('[updater] 服务端维护中，跳过本次提示，等下个周期再查')
    broadcast({ phase: 'up-to-date', version: app.getVersion() })
    scheduleNextCheck()
    return
  }

  if (!mandatory && version === prefs.ignoredVersion) {
    // 可选更新且用户已忽略该版本：静默，不打扰（强制更新不受忽略影响）
    broadcast({ phase: 'up-to-date', version: app.getVersion() })
    return
  }

  broadcast({ phase: 'available', version, mandatory, notes })
  // 强制：直接开始下载，不给「不更新」选项（§4.4）
  if (mandatory) void startDownload()
}

/** 最近一次 update-available 的清单引用（取安装包 size 做磁盘预检用）。 */
let lastUpdateInfo: { files?: Array<{ size?: number }>; version: string } | null = null

async function startDownload(): Promise<void> {
  broadcast({ phase: 'downloading', percent: 0, transferred: 0, total: 0 })
  try {
    const size = lastUpdateInfo?.files?.[0]?.size
    if (typeof size === 'number' && !(await checkDiskSpace(size))) {
      broadcast({
        phase: 'error',
        message: '磁盘空间不足，无法下载更新。请清理磁盘后重试。',
        retriable: true
      })
      return
    }
    await autoUpdater.downloadUpdate()
  } catch (e: unknown) {
    broadcast({
      phase: 'error',
      message: e instanceof Error ? e.message : String(e),
      retriable: true
    })
  }
}

/**
 * 初始化自动更新。必须在 app ready + createWindow() 之后调用（§4.4）。
 * 未打包环境默认 no-op；NOVA_DEV_UPDATE=1 时以 forceDevUpdateConfig 联调。
 */
export function initUpdater(): void {
  if (!canUpdate()) {
    console.info('[updater] 未打包环境，自动更新未启用（dev 联调设 NOVA_DEV_UPDATE=1）')
    return
  }
  if (DEV_UPDATE_ENABLED && !app.isPackaged) {
    autoUpdater.forceDevUpdateConfig = true
    console.info('[updater] dev 联调模式：清单来自 dev-app-update.yml')
  }

  loadPrefs()

  autoUpdater.allowDowngrade = false
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true // 下载完成即使用户不点安装，退出时也会装
  autoUpdater.logger = console

  autoUpdater.on('checking-for-update', () => {
    if (status.phase !== 'checking') broadcast({ phase: 'checking' })
  })

  autoUpdater.on('update-not-available', (info) => {
    retryCount = 0
    broadcast({ phase: 'up-to-date', version: info.version })
    scheduleNextCheck()
  })

  autoUpdater.on('update-available', (info) => {
    retryCount = 0
    lastUpdateInfo = info as { files?: Array<{ size?: number }>; version: string }
    const baseUrl = deriveBaseUrl(info)
    if (!baseUrl) {
      console.warn('[updater] 无法推导更新源地址，按无策略处理')
      handleUpdateAvailable(info.version, undefined)
      return
    }
    void fetchPolicy(baseUrl).then((p) => {
      policy = p
      handleUpdateAvailable(info.version, p?.announcement?.body)
    })
  })

  autoUpdater.on('download-progress', (p) => {
    broadcast({
      phase: 'downloading',
      percent: Math.min(100, Math.max(0, p.percent)),
      transferred: p.transferred,
      total: p.total
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    broadcast({
      phase: 'downloaded',
      version: info.version,
      mandatory
    })
    // 可选更新：下载完成后仅提示，安装动作由用户触发（IPC install）；
    // 强制更新：渲染层遮罩自动触发 install → quitAndInstall(true, true)。
    // autoInstallOnAppQuit 兜底：无论哪种，退出应用时都会装上。
  })

  autoUpdater.on('error', (e) => {
    const message = e?.message ?? String(e)
    if (currentSource === 'auto') {
      broadcast({ phase: 'error', message, retriable: true })
      scheduleRetry()
    } else {
      // 手动检查失败：只报错，不自动重试（用户自己决定何时再查）
      broadcast({ phase: 'error', message, retriable: false })
      broadcast({ phase: 'idle' })
    }
  })

  // ready 后 5s 首查（不拖慢启动感知）
  setTimeout(() => void doCheck('auto'), FIRST_CHECK_DELAY_MS)
}

// ---------------------------------------------------------------------------
// 供 IPC handler 调用的动作（handler 注册见 ipc/updaterHandlers.ts）
// ---------------------------------------------------------------------------

export function manualCheck(): void {
  void doCheck('manual')
}

export function manualDownload(): void {
  if (status.phase === 'available' || status.phase === 'error') {
    void startDownload()
  }
  // 其余状态下调用是幂等 no-op（downloaded 重复点击交给 UI 禁用）
}

export function installNow(): void {
  // 仅 downloaded 态有效；quitAndInstall(true, true)：静默安装 + 装完自启
  if (status.phase === 'downloaded') {
    setImmediate(() => autoUpdater.quitAndInstall(true, true))
  }
}

export function dismissVersion(version: string): void {
  if (!/^[\w.-]+$/.test(version)) return // 防御：版本号只允许常规字符
  prefs.ignoredVersion = version
  savePrefs()
  broadcast({ phase: 'up-to-date', version: app.getVersion() })
}

export function markAnnouncementSeen(id: string): void {
  prefs.seenAnnouncementId = id
  savePrefs()
}

export function getStatusSnapshot(): UpdateStatus {
  return currentStatus()
}
