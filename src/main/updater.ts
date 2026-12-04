import { app, BrowserWindow, net } from 'electron'
import { autoUpdater } from 'electron-updater'
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { statfs as statfsCb } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { verify, createPublicKey, type KeyObject } from 'node:crypto'
import {
  parseUpdatePolicy,
  cmpVersion,
  type UpdatePolicy,
  type UpdateStatus
} from '../shared/update'
import { UPDATE_CHANNELS } from './ipc/updaterHandlers'
import { launchMode } from './runtime/launchMode'
import { UPDATE_POLICY_PUBLIC_KEY } from './updatePolicyPublicKey'
import { verifyArtifactSignature, type ArtifactVerifyResult } from './updateArtifactSignature'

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
//  - 自动检查只在启动后做一次（5s 延迟），没有周期轮询；常驻期间靠手动检查或重启。
//  - 初始化必须在 app ready + 窗口创建之后：ready 前检查会让事件无监听者而静默丢失。
// ---------------------------------------------------------------------------

/**
 * 首次检查延迟：给首屏渲染让路，不拖慢启动感知。
 *
 * <p>自动检查只发生在启动后这一次，不再有周期轮询。客户端常驻期间要获取新版本，
 * 依赖用户重启、或设置页手动检查。</p>
 */
const FIRST_CHECK_DELAY_MS = 5_000
/**
 * 自动检查失败后的退避重试序列（1min / 4min / 15min）。
 * 用尽后本次启动不再自动检查 —— 保留重试是为了扛住启动瞬间的断网，不是周期轮询。
 */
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
/**
 * 是否允许跑更新流程。
 *
 * <p>打包判据走 launchMode.isPackagedBuild，不用 app.isPackaged —— 后者在未打包
 * 运行时也返回 true，会让 dev 也走进更新流程，接着又因为读不到
 * `resources/app-update.yml` 把 ENOENT 抛到设置页（就是下面那段注释里说的红字）。</p>
 */
const canUpdate = (): boolean => launchMode.isPackagedBuild || DEV_UPDATE_ENABLED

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
/**
 * 下载到的安装包是否已通过签名校验。
 *
 * <p>拿到 false 时绝不允许安装 —— 这是「更新源被换包」的唯一拦口。检查通过前
 * `autoInstallOnAppQuit` 也保持关闭，避免用户直接关窗就把未校验的包装上。</p>
 */
let artifactVerified = false
/** 启动后的首次（也是唯一一次）自动检查定时器；用户先手动检查时会被取消。 */
let firstCheckTimer: ReturnType<typeof setTimeout> | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryCount = 0
/**
 * 检查序号：每次 doCheck 自增，用来判定异步拉到的 policy 是否仍属于「当前这一轮检查」。
 * 拉取 policy 期间若又发起了新一轮检查，旧结果必须丢弃，否则会用旧版本覆盖新状态。
 */
let checkSeq = 0
/** electron-updater 的 error 事件不区分来源，用 currentSource 路由退避策略。 */
let currentSource: CheckSource = 'auto'
/** 防抖：checkForUpdates 进行中不重复触发。 */
let checking = false
/**
 * 更新器是否真正启用（清单存在 + 已通过打包/dev 开关检查）。
 *
 * <p>为什么要这个标志：`initUpdater` 在 dev 下会提前 return，但 IPC handler 仍然注册着，
 * 手动检查会走到 `doCheck`；而 electron-updater 在 dev 里找不到 `app-update.yml` 时
 * 会直接把 ENOENT 抛到设置页。所有检查入口统一用本标志挡掉，dev 下给可读提示。</p>
 */
let updaterEnabled = false
/**
 * 联调模式（NOVA_FAKE_UPDATE）：只注入「有新版本」状态，没有真实 feed。
 * 此时任何下载/安装动作都必须显式失败，而不是让 electron-updater 在未配置的
 * feed 上抛一个用户看不懂的错。
 */
let fakeUpdateMode = false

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
 * 更新静态源根地址（含尾斜杠）—— policy.json 与 latest.yml 同目录。
 *
 * 旧实现从 update-available 的 file.url 反推：manifest 里的文件名允许是**相对路径**
 * （electron-builder 默认写法，如 `Nova-Setup-1.0.1.exe`），按最后一个 '/' 截断会得到 null，
 * 于是整份策略（minVersion / 维护开关 / 公告）被静默跳过，且上一轮残留的 policy 继续生效。
 *
 * 改为读 electron-updater 自己那份配置：打包态 `resources/app-update.yml`，
 * dev 联调 `dev-app-update.yml`。它就是 electron-builder publish.url 的落地副本 ——
 * 真正的单一事实来源，不必在代码里硬编码第二份 URL，也不受清单书写格式影响。
 */
function resolveUpdateBaseUrl(): string | null {
  const candidates: string[] = []
  if (DEV_UPDATE_ENABLED && !launchMode.isPackagedBuild) {
    candidates.push(join(app.getAppPath(), 'dev-app-update.yml'))
  }
  candidates.push(join(process.resourcesPath, 'app-update.yml'))
  for (const file of candidates) {
    const url = readTopLevelUrlScalar(file)
    if (url) return url.endsWith('/') ? url : `${url}/`
  }
  console.warn('[updater] 未找到更新源配置（app-update.yml / dev-app-update.yml）')
  return null
}

/**
 * 从 electron-updater 生成的 YAML 里读顶层 `url` 标量。
 * 该文件由构建工具产出、形状固定（generic provider 的 url 恒在顶层），
 * 因此只做定向取值，不为一行配置引入 YAML 运行时依赖。
 */
function readTopLevelUrlScalar(file: string): string | null {
  try {
    if (!existsSync(file)) return null
    for (const raw of readFileSync(file, 'utf-8').split(/\r?\n/)) {
      const m = /^url:\s*(['"]?)([^'"\s#]+)\1\s*(?:#.*)?$/.exec(raw.trim())
      if (m && m[2]) return m[2]
    }
  } catch (e: unknown) {
    console.warn('[updater] 读取更新源配置失败:', file, e)
  }
  return null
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

function clearRetryTimer(): void {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

/**
 * 退避重试（仅启动自动检查失败时）：1/4/15min。
 *
 * <p>用尽后**停止本次启动的自动检查**，不再回落到周期轮询 —— 自动检查只在启动时发生一次。
 * 用户仍可在设置页手动检查，或者下次启动再查。</p>
 */
function scheduleRetry(): void {
  if (retryCount >= RETRY_DELAYS_MS.length) {
    console.warn('[updater] 启动检查重试用尽，本次启动不再自动检查（可在设置页手动检查）')
    return
  }
  clearRetryTimer()
  const delay = RETRY_DELAYS_MS[retryCount]
  retryCount += 1
  retryTimer = setTimeout(() => {
    retryTimer = null
    void doCheck('auto')
  }, delay)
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
  if (!updaterEnabled || !canUpdate() || checking) return

  // 终态守卫：「已下载待安装」是终态。若此时再发起检查并广播 checking，会把
  // downloaded 覆盖成 checking/available —— 而 installNow 只在 downloaded 态生效，
  // 于是「立即安装」被静默作废。下载中同理：重新检查会与进行中的下载并发、重复拉同一版本。
  if (status.phase === 'downloaded' || status.phase === 'downloading') return

  currentSource = source
  checking = true
  // 手动检查代表用户接管：清掉启动检查的退避计时，并且从现在起重新计失败次数
  if (source === 'manual') {
    clearRetryTimer()
    retryCount = 0
  }
  checkSeq += 1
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
    console.warn('[updater] 服务端维护中，跳过本次提示')
    broadcast({ phase: 'up-to-date', version: app.getVersion() })
    return
  }

  if (!mandatory && version === prefs.ignoredVersion) {
    // 可选更新且用户已忽略该版本：压住侧栏卡片，但**如实**保留「有新版本」状态
    // （带 ignored 标记），设置页可据此显示「已忽略」并提供恢复/更新出口。
    // 绝不能用当前版本广播 up-to-date —— 那等于谎报已是最新，并把用户锁死在旧版本。
    broadcast({
      phase: 'available',
      version,
      mandatory,
      currentVersion: app.getVersion(),
      notes,
      ignored: true
    })
    return
  }

  // 带 currentVersion：提示里要显示「1.0.4 → 1.0.5」，让用户知道自己在哪个版本上。
  broadcast({ phase: 'available', version, mandatory, currentVersion: app.getVersion(), notes })
  if (mandatory) {
    // 强制：直接开始下载，不给「不更新」选项（§4.4）。
    void startDownload()
  }
  // 可选更新仅提示、等用户决定；自动检查在本次启动已经用完，不再排下一次。
}

/** 最近一次 update-available 的清单引用（取安装包 size 做磁盘预检用）。 */
let lastUpdateInfo: { files?: Array<{ size?: number }>; version: string } | null = null

async function startDownload(): Promise<void> {
  if (fakeUpdateMode) {
    broadcast({
      phase: 'error',
      message: '联调模式（NOVA_FAKE_UPDATE）：不会真的下载更新。去掉该环境变量后重启即可恢复正常检查。',
      retriable: false
    })
    return
  }
  // 新一轮下载：校验状态先归零，校验通过前退出应用也不许自动装
  artifactVerified = false
  autoUpdater.autoInstallOnAppQuit = false
  broadcast({ phase: 'downloading', percent: 0, transferred: 0, total: 0 })
  try {
    const size = lastUpdateInfo?.files?.[0]?.size
    if (typeof size === 'number' && !(await checkDiskSpace(size))) {
      // 直接广播错误、不发 autoUpdater 'error' 事件 —— 这里没有可续的周期检查，
      // 失败即终点；用户可手动重试，磁盘清理后下次启动也会再查。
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

/** artifact 签名获取超时：一次小文件 HTTP，给足余量但不得拖住收尾流程。 */
const ARTIFACT_SIG_TIMEOUT_MS = 8_000

/** `update-downloaded` 事件里我们用到的字段（不依赖 electron-updater 的类型导出）。 */
type DownloadedInfo = {
  version: string
  downloadedFile: string
  fileName?: string
}

async function fetchSignature(url: string): Promise<string | null> {
  try {
    const r = await net.fetch(url, {
      signal: AbortSignal.timeout(ARTIFACT_SIG_TIMEOUT_MS),
      headers: { 'Cache-Control': 'no-cache' }
    })
    if (!r.ok) return null
    const text = (await r.text()).trim()
    return text || null
  } catch (e: unknown) {
    console.warn('[updater] 获取安装包签名失败:', url, e)
    return null
  }
}

/**
 * 校验下载到的安装包是否由发布私钥签过。
 *
 * <p>为什么校验字节而不是清单：electron-updater 的 sha512 来自 `latest.yml`，而清单与安装包
 * 同源同批上传 —— 能换包的人也能换哈希。签名必须覆盖安装包本身（见 updateArtifactSignature.ts）。</p>
 *
 * <p>签名文件与安装包同名同目录（`<name>.exe.sig`）。本地缓存文件名可能被 electron-updater
 * 规整过，因此按「事件 fileName → 本地 basename」依次试，任一命中即可。</p>
 */
async function verifyDownloadedArtifact(info: DownloadedInfo): Promise<ArtifactVerifyResult> {
  if (!UPDATE_POLICY_PUBLIC_KEY) {
    console.warn('[updater] 未配置签名公钥，跳过安装包校验（仅限一期联调）')
    return { ok: true }
  }
  if (!info.downloadedFile || !existsSync(info.downloadedFile)) {
    return { ok: false, reason: '安装包文件不存在' }
  }
  const baseUrl = resolveUpdateBaseUrl()
  if (!baseUrl) return { ok: false, reason: '未找到更新源地址' }

  const candidates = [info.fileName, basename(info.downloadedFile)].filter(
    (n): n is string => !!n
  )
  // 去重（事件名与本地名常常相同），并保持「先事件名、再本地名」的尝试顺序
  const names = Array.from(new Set(candidates))
  for (const name of names) {
    const sig = await fetchSignature(`${baseUrl}${encodeURIComponent(name)}.sig`)
    if (!sig) continue
    // 拿到签名就立即判：不匹配是告警，不该再拿另一个文件名去「碰运气」
    return verifyArtifactSignature(info.downloadedFile, sig, UPDATE_POLICY_PUBLIC_KEY)
  }
  return { ok: false, reason: '未找到安装包签名文件' }
}

/**
 * 下载完成后的收尾：验签通过才进入 downloaded 态。
 *
 * <p>失败时除了报错，还必须做两件事：关掉 `autoInstallOnAppQuit`、删掉已下载的文件。
 * 否则「用户直接关窗」就会把未校验的包装上，等于校验白做。</p>
 */
async function handleDownloaded(info: DownloadedInfo): Promise<void> {
  const result = await verifyDownloadedArtifact(info)
  if (!result.ok) {
    artifactVerified = false
    autoUpdater.autoInstallOnAppQuit = false
    try {
      unlinkSync(info.downloadedFile)
    } catch {
      // 删不掉也无所谓：状态机不会放行安装
    }
    console.error('[updater] 安装包校验失败，已丢弃:', result.reason, info.downloadedFile)
    broadcast({
      phase: 'error',
      message: `更新包完整性校验失败（${result.reason}），已丢弃。请到官网手动下载最新版本。`,
      retriable: false
    })
    return
  }
  artifactVerified = true
  autoUpdater.autoInstallOnAppQuit = true
  console.info('[updater] 安装包签名校验通过:', info.version)
  broadcast({ phase: 'downloaded', version: info.version, mandatory })
}

/**
 * 初始化自动更新。必须在 app ready + createWindow() 之后调用（§4.4）。
 * 未打包环境默认 no-op；NOVA_DEV_UPDATE=1 时以 forceDevUpdateConfig 联调。
 */
export function initUpdater(): void {
  /**
   * 联调开关：`NOVA_FAKE_UPDATE=1.0.5` 直接注入一个「有新版本」状态。
   *
   * <p>存在的理由：真实更新链路要求「打包态 + 静态更新源 + 已签名安装包」（见
   * dev-app-update.yml 的说明），只想看看提示卡长什么样时成本太高。这里只造状态、
   * 不触网、不下载、不安装；不设该变量时完全不存在这条路径。生产环境不会设置它。</p>
   */
  const fakeVersion = process.env['NOVA_FAKE_UPDATE']
  if (fakeVersion && /^\d+\.\d+\.\d+/.test(fakeVersion)) {
    console.info(`[updater] NOVA_FAKE_UPDATE=${fakeVersion}：注入联调用的假更新状态`)
    fakeUpdateMode = true
    loadPrefs()
    broadcast({
      phase: 'available',
      version: fakeVersion,
      mandatory: false,
      currentVersion: app.getVersion(),
      notes: '联调数据（NOVA_FAKE_UPDATE）：不会真的下载或安装。'
    })
    return
  }

  if (!canUpdate()) {
    console.info('[updater] 未打包环境，自动更新未启用（dev 联调设 NOVA_DEV_UPDATE=1）')
    return
  }
  if (DEV_UPDATE_ENABLED && !launchMode.isPackagedBuild) {
    autoUpdater.forceDevUpdateConfig = true
    console.info('[updater] dev 联调模式：清单来自 dev-app-update.yml')
  }

  // dev 下显式钉住清单路径：electron-updater 在未打包时会按自己的规则回落到
  // `resources/app-update.yml`，该文件在 dev 不存在，ENOENT 会直接冒到设置页
  //（用户看到的就是那条红字）。打包态保持 electron-updater 默认路径不变 ——
  // 安装包里 app-update.yml 由 electron-builder 生成，缺失属于打包错误，
  // 不应由这里静默吞掉。
  if (!launchMode.isPackagedBuild) {
    const devConfig = join(app.getAppPath(), 'dev-app-update.yml')
    if (!existsSync(devConfig)) {
      console.warn('[updater] 未找到 dev-app-update.yml，dev 自动更新停用:', devConfig)
      return
    }
    autoUpdater.updateConfigPath = devConfig
  }
  updaterEnabled = true

  loadPrefs()

  autoUpdater.allowDowngrade = false
  autoUpdater.autoDownload = false
  // 默认不自动装：只有签名校验通过的包才把这项打开（见 handleDownloaded）。
  // 否则「用户不点安装、直接关窗」会绕过校验把未验证的包装上。
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.logger = console

  autoUpdater.on('checking-for-update', () => {
    if (status.phase !== 'checking') broadcast({ phase: 'checking' })
  })

  autoUpdater.on('update-not-available', (info) => {
    clearRetryTimer()
    retryCount = 0
    broadcast({ phase: 'up-to-date', version: info.version })
  })

  autoUpdater.on('update-available', (info) => {
    clearRetryTimer()
    retryCount = 0
    lastUpdateInfo = info as { files?: Array<{ size?: number }>; version: string }
    const baseUrl = resolveUpdateBaseUrl()
    if (!baseUrl) {
      // 源地址不可得：显式降级为「无策略」，并清掉上一轮残留的 policy。
      // 残留会让旧的 minVersion / 维护开关继续对新清单生效 —— 错配且不可见。
      policy = null
      handleUpdateAvailable(info.version, undefined)
      return
    }
    // 用检查序号做闸门：拉 policy 是异步的（最长 5s），期间可能又发起一轮检查。
    // 旧一轮的结果必须丢弃，否则会拿旧版本号广播 available，覆盖新一轮状态。
    const seq = checkSeq
    void fetchPolicy(baseUrl).then((p) => {
      if (seq !== checkSeq) {
        console.warn('[updater] 丢弃过期的 policy 拉取结果（已有新一轮检查）')
        return
      }
      // 取不到有效策略（缺失 / 非 JSON / schema 不合法 / 验签不通过）时同样显式清空，
      // 语义是「本轮无策略 = 永不强推」，而不是沿用旧值。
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
    // 下载完成 ≠ 可安装：先验安装包签名，通过后才进入 downloaded 态。
    void handleDownloaded(info as DownloadedInfo)
    // 可选更新：下载完成后仅提示，安装动作由用户触发（IPC install）；
    // 强制更新：渲染层遮罩自动触发 install → quitAndInstall(true, true)。
    // autoInstallOnAppQuit 在校验通过后打开，作为「用户一直不点安装」的兜底。
  })

  autoUpdater.on('error', (e) => {
    const message = e?.message ?? String(e)
    if (currentSource === 'auto') {
      broadcast({ phase: 'error', message, retriable: true })
      scheduleRetry()
      return
    }
    // 手动触发（用户在设置页点「检查更新」或「立即更新」）：不自动重试，
    // 由用户决定何时再试。
    //
    // 这里**不能**紧跟一条 `broadcast({ phase: 'idle' })`。原先写了，结果是错误
    // 提示永远看不见：两次同步 broadcast 在 React 18 下被批处理合并，UI 只会收到
    // 最终的 idle；而侧栏横条也不会兜底显示（它的显示条件是 userInitiated，
    // 手动检查不会置该标记）。于是用户点了检查、失败了，界面上什么都没发生。
    //
    // 保留 error 相位是安全的：设置页 error 分支自带「重试」按钮，下一次检查
    // 开始时会广播 checking 把它顶掉，不会卡死。
    const duringDownload = status.phase === 'downloading'
    broadcast({ phase: 'error', message, retriable: duringDownload })
  })

  // 启动后 5s 首查（不拖慢启动感知）—— 这是本次启动唯一的一次自动检查。
  firstCheckTimer = setTimeout(() => {
    firstCheckTimer = null
    void doCheck('auto')
  }, FIRST_CHECK_DELAY_MS)
}

// ---------------------------------------------------------------------------
// 供 IPC handler 调用的动作（handler 注册见 ipc/updaterHandlers.ts）
// ---------------------------------------------------------------------------

export function manualCheck(): void {
  if (fakeUpdateMode) return
  // dev（未打包且未设 NOVA_DEV_UPDATE=1）不启用更新器：给可读文案，
  // 而不是把 electron-updater 的 ENOENT 原样抛到设置页。
  if (!updaterEnabled) {
    broadcast({
      phase: 'error',
      retriable: false,
      message: '当前为开发版（未打包），自动更新只在安装版中启用。'
    })
    return
  }
  // 用户在启动 5s 内先点了「检查更新」：取消随后的首次自动检查，避免连续查两次。
  if (firstCheckTimer) {
    clearTimeout(firstCheckTimer)
    firstCheckTimer = null
  }
  // 手动检查接管本轮：停掉启动检查的退避计时，失败后由用户决定是否再试。
  clearRetryTimer()
  void doCheck('manual')
}

export function manualDownload(): void {
  if (status.phase === 'available' || status.phase === 'error') {
    // 用户主动点下载：失败不进入启动检查的退避序列，由用户决定何时重试。
    currentSource = 'manual'
    void startDownload()
  }
  // 其余状态下调用是幂等 no-op（downloaded 重复点击交给 UI 禁用）
}

export function installNow(): void {
  // 仅 downloaded 态有效；quitAndInstall(true, true)：静默安装 + 装完自启
  if (status.phase === 'downloaded') {
    // 双保险：正常路径下 downloaded 只在验签通过后才出现，这里再挡一次，
    // 防止将来有人直接改状态却没走 handleDownloaded。
    if (!artifactVerified) {
      console.error('[updater] 拒绝安装：安装包未通过签名校验')
      broadcast({
        phase: 'error',
        message: '更新包未通过完整性校验，已阻止安装。请到官网手动下载。',
        retriable: false
      })
      return
    }
    setImmediate(() => autoUpdater.quitAndInstall(true, true))
  }
}

export function dismissVersion(version: string): void {
  if (!/^[\w.-]+$/.test(version)) return // 防御：版本号只允许常规字符
  prefs.ignoredVersion = version
  savePrefs()
  // 忽略只压住侧栏卡片：当前已是 available 态，原样广播并打 ignored 标记，
  // 让设置页立刻切到「已忽略」展示，而不是谎报 up-to-date。
  if (status.phase === 'available') {
    broadcast({ ...status, ignored: true })
  }
}

/**
 * 取消「忽略此版本」（设置页「恢复提醒」）。
 *
 * <p>清空 userData 里的 ignoredVersion，并把当前 available 态的 ignored 标记撤掉，
 * 让侧栏卡片重新弹出、设置页回到正常提示。和 dismiss 互逆，是忽略机制的逃生口——
 * 此前一旦忽略就再无出口，连手动检查都查不出被忽略的版本。</p>
 */
export function unignoreVersion(): void {
  if (!prefs.ignoredVersion) return
  prefs.ignoredVersion = undefined
  savePrefs()
  if (status.phase === 'available') {
    broadcast({ ...status, ignored: false })
  }
}

/**
 * 清除失败态（用户主动关闭提示）。
 *
 * <p>error 是终态：自动检查路径有退避重试，但 `retriable:false`（验签失败、磁盘不足、
 * 联调模式…）不会自愈。没有这个出口，那条「更新失败」就会永久钉在侧栏底部 ——
 * 用户既修不好它，也关不掉它。</p>
 *
 * <p>只清显示，不改任何偏好：下次手动检查或下次启动的自动检查仍会照常进行。</p>
 */
export function clearError(): void {
  if (status.phase === 'error') broadcast({ phase: 'idle' })
}

export function markAnnouncementSeen(id: string): void {
  prefs.seenAnnouncementId = id
  savePrefs()
}

export function getStatusSnapshot(): UpdateStatus {
  return currentStatus()
}
