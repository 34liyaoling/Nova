import { exec, spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { basename } from 'path'
import { pathToFileURL } from 'url'
import { crashLog } from '../log'

/**
 * MCP 工具注解（2025-03-26 版规范引入）。
 *
 * <p><b>全部是 hint，不是承诺</b>：规范明确要求客户端把来自**不可信 server** 的注解
 * 当作未声明处理。默认值刻意取最坏 —— 没写的工具视为"非只读 + 可能破坏 +
 * 非幂等 + 开放世界"。所以这里只负责如实搬运，采信与否由上层按 server 信任级别决定。</p>
 */
export interface McpToolAnnotations {
  title?: string
  /** true = 不修改环境。默认 false。 */
  readOnlyHint?: boolean
  /** true = 可能做破坏性更新（覆盖/删除）；false = 只增。默认 **true**。 */
  destructiveHint?: boolean
  /** true = 同参数重复调用无额外影响。默认 false。 */
  idempotentHint?: boolean
  /** true = 会与开放世界的外部实体交互。默认 **true**。 */
  openWorldHint?: boolean
}

/** tools/list 返回的工具描述（最小集）。 */
export interface McpToolDef {
  name: string
  description?: string
  /** 工具的 JSON Schema（MCP 字段名 inputSchema）。 */
  inputSchema?: Record<string, unknown>
  /** server 自报的行为注解；可能缺失。**不可信**。 */
  annotations?: McpToolAnnotations
}

/** 一次进行中的 JSON-RPC 请求。 */
interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** MCP 协议版本（与 server 协商用）。 */
const PROTOCOL_VERSION = '2024-11-05'
/**
 * 普通调用超时（默认 600s，对齐后端 MCP 档窗口 620s）。
 *
 * 窗口大小必须匹配「合法最长回话时间」：MCP 工具可能真的跑几分钟（构建、抓取、
 * 浏览器操作），所以默认放到 600s，后端 `agent.tool-wait.mcp-seconds=620` 覆盖它。
 * 但这也意味着**单个卡死的 server 会占住一个调用 10 分钟**，因此截图 / 浏览器
 * 这类已知会假死的 server 必须在 `mcp.json` 里显式配 `callTimeoutMs`（`windows`
 * 用 60000），不要靠默认值兜。
 */
const DEFAULT_TIMEOUT_MS = 600_000
/**
 * 半开探测超时：重建后第一个调用只验证「进程是否还活着」，
 * 比常规超时短得多，避免探测本身把恢复窗口拖长。
 */
export const PROBE_TIMEOUT_MS = 10_000
/** 重建/半开期间其它调用最多等待多久（超出返回可读失败，不忙等）。 */
export const RESTART_WAIT_MS = 3_000
/** 初始化超时：首次启动 server 可能要装依赖，放长。 */
const INIT_TIMEOUT_MS = 120_000
/** 默认并发上限：同一 server 同时执行的调用数。截图/浏览器类服务应配成 1。 */
const DEFAULT_MAX_CONCURRENT = 2
/** 两阶段终止：温和终止后留给进程自行退出的时间，到点仍存活才强杀。 */
export const KILL_GRACE_MS = 500
/** server stderr 保留的尾部长度：只为失败归因留证据，不做全量落盘（避免日志刷屏）。 */
const STDERR_TAIL_MAX = 2_048

/**
 * 请求失败分类（仅半开探测判定用）：
 * - `timeout` / `transport`：进程不响应或连接已断 → 探测失败，保持不可用；
 * - `rpc`：server 回了 JSON-RPC 错误 → 进程活着，探测算成功。
 */
type McpErrorKind = 'timeout' | 'transport' | 'rpc'

function mcpError(message: string, kind: McpErrorKind): Error {
  const err = new Error(message) as Error & { mcpKind?: McpErrorKind }
  err.mcpKind = kind
  return err
}

/** server 是否给出了「非超时」的回应（含 JSON-RPC 错误）。 */
function isResponsiveError(error: unknown): boolean {
  return (error as { mcpKind?: McpErrorKind } | null)?.mcpKind === 'rpc'
}

export interface KillSpec {
  cmd: string
  args: string[]
}

/**
 * 构造终止进程树的命令（纯函数，便于单测）。
 *
 * Windows：`taskkill /T` 温和，带 `/F` 才强杀；
 * 其它平台：向**进程组**（`-<pid>`）发 TERM / KILL。
 */
export function buildKillCommand(
  pid: number,
  force: boolean,
  platform: string = process.platform
): KillSpec {
  if (platform === 'win32') {
    const args = ['/PID', String(pid), '/T']
    if (force) args.push('/F')
    return { cmd: 'taskkill', args }
  }
  return { cmd: 'kill', args: [force ? '-KILL' : '-TERM', `-${pid}`] }
}

export interface ExitAwareChild {
  exitCode?: number | null
  killed?: boolean
}

/** 进程是否仍存活（exitCode 已落定，或已被 kill 过，都算退出）。 */
export function isChildAlive(child: ExitAwareChild): boolean {
  return child.exitCode == null && !child.killed
}

export type KillTimer = (fn: () => void, ms: number) => { unref?: () => void }

/**
 * 两阶段终止的第二步：`delayMs` 到点时**仍存活**才强杀。
 *
 * 定时器 unref，不阻塞调用方也不阻塞进程退出；进程已退出则什么也不做，
 * 因此调用链不需要 await 这 500ms。
 */
export function scheduleForceKill(
  child: ExitAwareChild,
  pid: number,
  forceKill: (pid: number) => void,
  delayMs: number = KILL_GRACE_MS,
  timer: KillTimer = (fn, ms) => setTimeout(fn, ms)
): void {
  const handle = timer(() => {
    if (!isChildAlive(child)) return
    forceKill(pid)
  }, delayMs)
  handle.unref?.()
}

export type ServiceState = 'ready' | 'restarting' | 'half-open' | 'failed'

export interface TimerHandle {
  unref?: () => void
}

/** 注入时钟/定时器只为让状态机可测；生产用默认实现。 */
export interface GateClock {
  now: () => number
  setTimeout: (fn: () => void, ms: number) => TimerHandle
  clearTimeout: (handle: TimerHandle) => void
}

const REAL_CLOCK: GateClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout)
}

/**
 * 「重建 → 半开 → 就绪」状态机。
 *
 * 重建完成后不立即放开：只让第一个调用作为**探测**进来（10s 超时）。
 * - 探测成功（含工具返回业务失败 / JSON-RPC 错误）→ `ready`，等待中的调用放行；
 * - 探测超时或连接失败 → `failed`，后续调用快速失败；
 * - 其它调用在 restarting / half-open 期间用 Promise 等待状态变化（不忙等），
 *   最多等 `RESTART_WAIT_MS`（3 秒），超时返回可读失败。
 */
export class HalfOpenGate {
  private state: ServiceState = 'ready'
  /** 半开期间探测名额是否已被占用（保证只放行 1 个）。 */
  private probeClaimed = false
  private readonly waiters = new Set<() => void>()
  private readonly clock: GateClock
  /** failed 状态的可读文案（重建失败 / 已停止）。 */
  private failedReason: string | null = null

  constructor(
    private readonly label: string,
    clock: Partial<GateClock> = {}
  ) {
    this.clock = {
      now: clock.now ?? REAL_CLOCK.now,
      setTimeout: clock.setTimeout ?? REAL_CLOCK.setTimeout,
      clearTimeout: clock.clearTimeout ?? REAL_CLOCK.clearTimeout
    }
  }

  get current(): ServiceState {
    return this.state
  }

  beginRestart(): void {
    this.state = 'restarting'
    this.probeClaimed = false
    this.failedReason = null
    this.wake()
  }

  finishRestart(): void {
    this.state = 'half-open'
    this.probeClaimed = false
    this.failedReason = null
    this.wake()
  }

  /**
   * 进入不可用终态；reason 可自定义文案（如重建失败的真实原因）。
   *
   * 传了 reason 时必须把它透出来 —— 固定文案会把「spawn 失败 / 握手超时 / tools/list 报错」
   * 抹成一模一样的「暂不可用」，现场就再无归因依据。
   */
  fail(reason?: string): void {
    this.state = 'failed'
    this.probeClaimed = false
    this.failedReason = reason
      ? `MCP 服务「${this.label}」重建失败：${reason}`
      : `MCP 服务「${this.label}」重建失败，暂不可用`
    this.wake()
  }

  probeSucceeded(): void {
    if (this.state !== 'half-open') return
    this.state = 'ready'
    this.probeClaimed = false
    this.wake()
  }

  probeFailed(): void {
    if (this.state !== 'half-open') return
    this.fail()
  }

  /**
   * 过闸：ready 直接放行；half-open 只让**第一个**调用成为探测；
   * 其余情况等待状态变化，最多 3 秒。
   */
  async enter(): Promise<{ probe: boolean }> {
    const deadline = this.clock.now() + RESTART_WAIT_MS
    for (;;) {
      if (this.state === 'ready') return { probe: false }
      if (this.state === 'failed') throw new Error(this.failedMessage())
      if (this.state === 'half-open' && !this.probeClaimed) {
        this.probeClaimed = true
        return { probe: true }
      }
      const remaining = deadline - this.clock.now()
      if (remaining <= 0) throw new Error(this.timeoutMessage())
      await this.waitForChange(remaining)
    }
  }

  private failedMessage(): string {
    return this.failedReason ?? `MCP 服务「${this.label}」重建失败，暂不可用`
  }

  private timeoutMessage(): string {
    return `MCP 服务「${this.label}」正在重建，等待超时，本次未执行`
  }

  /** 注册一个等待方；状态变化唤醒，超时以可读错误收尾（定时器 unref）。 */
  private waitForChange(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const onTimeout = (): void => {
        if (settled) return
        settled = true
        this.waiters.delete(waiter)
        reject(new Error(this.timeoutMessage()))
      }
      const timer = this.clock.setTimeout(onTimeout, timeoutMs)
      timer.unref?.()
      const waiter = (): void => {
        if (settled) return
        settled = true
        this.clock.clearTimeout(timer)
        resolve()
      }
      this.waiters.add(waiter)
    })
  }

  private wake(): void {
    const waiters = Array.from(this.waiters)
    this.waiters.clear()
    for (const waiter of waiters) waiter()
  }
}

/**
 * shell 模式下需要自行加引号：Node 在 `shell: true` 时**不会**转义参数，
 * 含空格/特殊字符的参数会被 shell 拆开。参数来自本地配置（非模型输出），
 * 但仍按最小惊讶原则做保守引用。
 */
function quoteForShell(arg: string): string {
  if (!/[ \t"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/"/g, '""')}"`
}

/**
 * 单个 MCP server 的 stdio 客户端：JSON-RPC 2.0 over 子进程 stdin/stdout。
 *
 * 主动请求只实现我们需要的三条：`initialize` / `tools/list` / `tools/call`。
 * server→client 的请求实现一条 `roots/list`（MCP Roots 协议）—— 它是「server 侧
 * 目录白名单」的唯一更新通道：像 code-tools-mcp 这类会自己校验路径的 server，
 * 启动后把根固定死，只能靠这条协议改（见 McpManager.currentRoots 的说明）。
 * 其余 server→client 请求（sampling / elicitation）我们没声明能力，按规范回
 * Method not found。
 *
 * 失控防护（与本文件之外的第三方 server 实现无关，因此对新增 server 同样生效）：
 * - 单次调用硬超时，超时即**按进程树**杀掉 server（含它派生的浏览器等孙进程）；
 * - 同一 server 并发上限，超限直接拒绝（不排队，排队只会让堆积更晚暴露）；
 * - 超时后通过 onUnhealthy 通知上层重建该 server，避免半死进程继续被复用。
 */
export class McpClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  /**
   * 在途调用的会话归属：conversationId → 该会话发起的 requestId 集合。
   * 取消链路据此按会话批量取消（cancelByConversation）。
   */
  private readonly inflightByConv = new Map<number, Set<number>>()
  /** syncRoots 的等待方：server 回问 roots/list 并应答后唤醒（含超时兜底）。 */
  private readonly rootsWaiters: Array<() => void> = []
  private buffer = ''
  private ready = false
  private closed = false
  /** 当前并发在途调用数（tools/call 维度，不含握手与目录请求）。 */
  private activeCalls = 0
  /** 已判定不可用（超时/终止）：不再接受新调用，等上层重建。 */
  private unhealthy = false
  /** 重建 → 半开 → 就绪的状态机（gating 的唯一事实来源）。 */
  private readonly gate: HalfOpenGate
  /** server stderr 的尾部（≤2KB）：随失败日志一并落盘，用于归因。 */
  private stderrTail = ''
  /** 最近一次落终态的时刻（毫秒）与原因；供上层判定冷却再试。 */
  private failedTime: number | null = null
  private lastFailureReason = ''

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly label: string,
    /**
     * 是否经 shell 启动。Windows 上 `npx` 是 `.cmd` 批处理，`shell:false` 会 ENOENT；
     * 而 `uvx` 是真 `.exe` 不需要。由上层按命令形态决定（见 McpManager.needsShell）。
     */
    private readonly useShell = false,
    /**
     * 子进程起始目录。由上层传入沙箱基目录，使 server 内部按相对路径解析时
     * 也落在沙箱内，而不是从 Electron 进程 cwd 出发。
     */
    private readonly cwd?: string,
    /**
     * 可读根目录提供者（MCP Roots 协议）。server 问 roots/list 时调用，
     * 返回本次允许它访问的绝对路径列表。
     */
    private readonly rootsProvider?: () => string[],
    /** 单 server 可调策略：超时、并发上限、超时后的重启通知、注入环境变量。 */
    private readonly options: {
      callTimeoutMs?: number
      maxConcurrent?: number
      onUnhealthy?: (reason: string) => void
      /** 追加给子进程的环境变量（与父进程环境合并，同名覆盖）。 */
      env?: Record<string, string>
      /** 测试注入：替换 Date.now / setTimeout；生产不传，默认值不变。 */
      clock?: Partial<GateClock>
    } = {}
  ) {
    this.gate = new HalfOpenGate(label, options.clock)
  }

  /** 单次调用超时（配置优先，非法值回落默认）。 */
  private get callTimeoutMs(): number {
    const v = this.options.callTimeoutMs
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : DEFAULT_TIMEOUT_MS
  }

  /** 并发上限（配置优先，非法值回落默认）。 */
  private get maxConcurrent(): number {
    const v = this.options.maxConcurrent
    return typeof v === 'number' && Number.isFinite(v) && v > 0
      ? Math.floor(v)
      : DEFAULT_MAX_CONCURRENT
  }

  get isReady(): boolean {
    return this.ready
  }

  /** 当前 gating 状态（上层 finally 兜底时用来判断是否停在 restarting）。 */
  get state(): ServiceState {
    return this.gate.current
  }

  /** 最近一次落终态的时刻；未失败过为 null（冷却再试的起点）。 */
  get failedAt(): number | null {
    return this.failedTime
  }

  /** 最近一次失败原因（空串 = 未失败过）。 */
  get failureReason(): string {
    return this.lastFailureReason
  }

  /** server stderr 尾部（重建失败落盘时读取）。 */
  get stderrTailText(): string {
    return this.stderrTail
  }

  /**
   * 启动子进程并完成 initialize 握手；失败抛错，由上层降级处理。
   *
   * @param initTimeoutMs 握手超时。上层按命令形态分级传入（本地脚本 15s、npx/uvx 60s），
   *   缺省仍是 120s 以兼容直接调用方。
   */
  async start(initTimeoutMs: number = INIT_TIMEOUT_MS): Promise<void> {
    // 重建复用同一个 client 对象（等待中的调用持有它的引用），因此每次启动
    // 都要清掉上一次的协议缓冲与关闭标记，再 spawn 一个**全新**进程。
    this.buffer = ''
    this.stderrTail = ''
    this.closed = false
    this.ready = false
    this.child = spawn(this.command, this.useShell ? this.args.map(quoteForShell) : this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: this.useShell,
      cwd: this.cwd,
      // 继承父进程环境（PATH 等必须保留），再叠加插件自己的变量（同名覆盖）。
      env: { ...process.env, ...(this.options.env ?? {}) }
    })
    this.child.stdout.setEncoding('utf-8')
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk))
    // server 常把启动日志写 stderr：只记录，不参与协议解析。
    // 保留尾部 2KB 供失败归因；不落盘全部内容，避免长跑服务把日志刷满。
    this.child.stderr.setEncoding('utf-8')
    this.child.stderr.on('data', (chunk: string) => {
      const text = String(chunk).trim()
      if (text) console.warn(`[mcp:${this.label}] ${text}`)
      this.stderrTail = (this.stderrTail + String(chunk).trimEnd() + '\n').slice(-STDERR_TAIL_MAX)
    })
    this.child.on('exit', (code) => this.onExit(code))
    this.child.on('error', (err) => this.onError(err))

    await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        // 声明 roots 能力：server 初始化后会主动问一次 roots/list，并在收到
        // notifications/roots/list_changed 后重新拉取。不声明的话，server 只能拿它
        // 启动时的 cwd 当唯一可读根 —— 用户在会话里换过的项目目录一律被判越界。
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: 'nova', version: '1.0.1' }
      },
      initTimeoutMs
    )
    // 握手第二步是「通知」，无 id、不需要响应。
    this.notify('notifications/initialized', {})
    this.ready = true
  }

  async listTools(): Promise<McpToolDef[]> {
    const res = (await this.request('tools/list', {})) as { tools?: McpToolDef[] }
    return Array.isArray(res?.tools) ? res.tools : []
  }

  /**
   * 调用一个 MCP 工具，返回拼接后的文本内容。
   *
   * 重建/半开期间先过闸：普通调用最多等 3 秒（等到 ready 就继续，否则返回可读失败）；
   * 半开时**第一个**进来的调用作为探测，用更短的 10s 超时验证进程是否恢复。
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    conversationId?: number
  ): Promise<{ text: string; isError: boolean }> {
    const { probe } = await this.gate.enter()
    if (this.activeCalls >= this.maxConcurrent) {
      // 不排队：排队只会把"进程堆积"推迟到更晚暴露，而且让用户以为还在正常执行。
      throw new Error(
        `MCP 服务「${this.label}」已有 ${this.activeCalls} 个调用在执行（并发上限 ${this.maxConcurrent}），本次已拒绝`
      )
    }
    this.activeCalls++
    try {
      const res = (await this.request(
        'tools/call',
        { name, arguments: args ?? {} },
        probe ? PROBE_TIMEOUT_MS : this.callTimeoutMs,
        conversationId,
        { probe }
      )) as {
        content?: Array<{ type?: string; text?: string }>
        isError?: boolean
      }
      if (probe) this.settleProbe(true)
      const text = (res?.content ?? [])
        .filter((c) => c?.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text as string)
        .join('\n')
      return { text: text || '(空结果)', isError: Boolean(res?.isError) }
    } catch (e) {
      // 探测超时/连接失败 → 保持不可用；server 回了 JSON-RPC 错误说明进程还活着，算成功。
      if (probe) this.settleProbe(isResponsiveError(e))
      throw e
    } finally {
      this.activeCalls--
    }
  }

  /**
   * 上层开始重建：丢弃旧进程与在途请求，后续调用排队等待（不会打到旧 child）。
   *
   * 幂等但**仍要清理**：重试时 gate 已经是 `restarting`，只跳过状态迁移；
   * 若连杀树也一起跳过，上一轮「半启动」的进程会被留在后台继续吃资源，
   * 下一轮 start() 又会 spawn 一个新进程，进程只增不减。
   */
  beginRestart(): void {
    const alreadyRestarting = this.gate.current === 'restarting'
    this.unhealthy = true
    this.ready = false
    this.closed = true
    this.failedTime = null
    this.lastFailureReason = ''
    if (!alreadyRestarting) this.gate.beginRestart()
    this.killChildTree()
    this.flushRootsWaiters()
    this.rejectAllPending('MCP 服务正在重建')
  }

  /** 重建成功（新进程握手 + 目录拉取）：进入半开，只放第一个探测调用进来。 */
  finishRestart(): void {
    if (this.closed) return
    this.unhealthy = false
    this.ready = true
    this.gate.finishRestart()
  }

  /**
   * 重建失败：落不可用终态，后续调用立即拿到带原因的可读失败。
   *
   * **不允许早退**：超时链路已由 failHard() 把 closed 置 true，此时重建再失败
   * （初始化 / tools/list 抛错）必须照样落终态；否则 gate 停在 restarting，
   * 每次调用都白等 3 秒后才收到「正在重建」的假象。
   * 失败时刻与原因一并记下，供上层判定「冷却后再试」。
   */
  markRestartFailed(reason: string): void {
    this.unhealthy = true
    this.ready = false
    this.closed = true
    this.failedTime = this.options.clock?.now?.() ?? Date.now()
    this.lastFailureReason = reason
    this.gate.fail(reason)
    this.killChildTree()
    this.flushRootsWaiters()
    this.rejectAllPending(`MCP 服务重建失败：${reason}`)
  }

  /** 探测调用落定：成功恢复 ready；失败则进入不可用终态并回收进程。 */
  private settleProbe(ok: boolean): void {
    if (ok) {
      this.unhealthy = false
      this.gate.probeSucceeded()
      return
    }
    this.unhealthy = true
    this.ready = false
    this.closed = true
    this.failedTime = this.options.clock?.now?.() ?? Date.now()
    this.lastFailureReason = '重建后的探测调用失败（进程不响应）'
    this.gate.probeFailed()
    this.killChildTree()
    this.flushRootsWaiters()
    this.rejectAllPending('MCP 服务重建失败，暂不可用')
  }

  /**
   * 取消某会话全部在途调用（用户停止任务时由 McpManager 调用）。
   *
   * 两步走，与 MCP 规范一致：
   * 1. 向 server 发 `notifications/cancelled`（stdio 传输的标准取消路径，
   *    即发即弃）—— server SHOULD 停止处理，但 MAY 忽略（请求未知 /
   *    已完成 / 不可取消），这是协议内的预期竞态；
   * 2. 本地立即 reject 在途 Promise —— 不等 server 回应，取消语义对
   *    调用方同步生效（server 内部是否真停不影响客户端收尾）。
   *
   * @returns 实际取消的在途调用数（0 = 该会话当前没有在跑的 MCP 调用）。
   */
  cancelByConversation(conversationId: number, reason = '用户取消任务'): number {
    const ids = this.inflightByConv.get(conversationId)
    if (!ids || ids.size === 0) return 0
    let cancelled = 0
    for (const id of Array.from(ids)) {
      const p = this.pending.get(id)
      if (!p) continue // 已落定（resolve/reject 会自行清理 inflight）
      this.notify('notifications/cancelled', { requestId: id, reason })
      p.reject(new Error(`MCP 调用已取消：${reason}`))
      cancelled++
    }
    return cancelled
  }

  /**
   * 告诉 server「可读根集合变了」，并等它完成重新拉取（MCP Roots 协议）。
   *
   * 协议路径：客户端发 `notifications/roots/list_changed` → server 回问 `roots/list`
   * → 我们在 handleServerRequest 里应答 → server 应用新根。所以等待点是「收到并应答
   * 那次 roots/list」。
   *
   * 不支持 roots 的 server 会忽略这条通知，因此必须有超时兜底：宁可多等一小会，
   * 也不能因为一个不响应的 server 把检索卡死。
   */
  async syncRoots(timeoutMs = 500): Promise<void> {
    if (!this.child || !this.ready) return
    const done = new Promise<void>((resolve) => {
      let waiter: () => void = () => {}
      const timer = setTimeout(() => {
        const i = this.rootsWaiters.indexOf(waiter)
        if (i >= 0) this.rootsWaiters.splice(i, 1)
        resolve()
      }, timeoutMs)
      waiter = (): void => {
        clearTimeout(timer)
        resolve()
      }
      this.rootsWaiters.push(waiter)
    })
    this.notify('notifications/roots/list_changed', {})
    await done
  }

  /** 唤醒全部 syncRoots 等待方（已应答 / 连接关闭 / 进程退出）。 */
  private flushRootsWaiters(): void {
    const waiters = this.rootsWaiters.splice(0)
    for (const w of waiters) w()
  }

  /** 关闭子进程并让所有在途请求失败。 */
  stop(): void {
    this.closed = true
    this.ready = false
    this.unhealthy = true
    // 终态：重建/半开期间等待中的调用立即拿到可读失败。
    this.gate.fail('MCP 连接已关闭')
    this.flushRootsWaiters()
    this.rejectAllPending('MCP 连接已关闭')
    // 必须杀**进程树**：server 常是 uvx/npx 这类启动器，真正的服务与它派生的
    // 浏览器等孙进程都不在直接子进程下，child.kill() 会留下它们继续吃 CPU。
    this.killChildTree()
  }

  /**
   * 判定该 server 不可用：杀进程树、让在途请求失败、通知上层重建。
   *
   * 为什么超时就要杀：超时意味着 server 已经不响应 JSON-RPC，它内部的
   * 子进程（截图链路拉起的 headless 浏览器）会继续占 CPU 与内存，并让
   * 后续重试继续往上叠。杀树是唯一能立刻回收资源的动作。
   */
  private failHard(reason: string): void {
    if (this.unhealthy) return
    this.unhealthy = true
    this.ready = false
    this.closed = true
    // 重建期间后续调用先排队，等半开探测结果（见 beginRestart / finishRestart）。
    this.gate.beginRestart()
    this.killChildTree()
    this.flushRootsWaiters()
    this.rejectAllPending(`MCP 服务已终止：${reason}`)
    this.options.onUnhealthy?.(reason)
  }

  /**
   * 两阶段终止进程树：
   * 1. **温和终止**（Windows `taskkill /T`，其它平台进程组 SIGTERM）；
   * 2. 500ms 后仍存活才**强杀**（Windows `/F`，其它平台 SIGKILL）。
   *
   * 第二步的定时器 unref，调用方不等待这 500ms（保持同步/短路径返回）。
   */
  private killChildTree(): void {
    const child = this.child
    this.child = null
    if (child) this.terminateTree(child)
  }

  /** 对一棵进程树执行「温和 → 延时强杀」；child 由调用时捕获，不受 this.child 清空影响。 */
  private terminateTree(child: ChildProcessWithoutNullStreams): void {
    const pid = child.pid
    if (pid == null) return
    this.signalTree(child, pid, false)
    scheduleForceKill(child, pid, (p) => this.signalTree(child, p, true))
  }

  /** 向进程树发一次信号（force=false 温和 / true 强杀）。 */
  private signalTree(
    child: ChildProcessWithoutNullStreams,
    pid: number,
    force: boolean
  ): void {
    const spec = buildKillCommand(pid, force, process.platform)
    if (process.platform === 'win32') {
      try {
        exec(`${spec.cmd} ${spec.args.join(' ')}`, () => {})
      } catch {
        try {
          child.kill(force ? 'SIGKILL' : 'SIGTERM')
        } catch {
          /* 忽略：进程可能已退出 */
        }
      }
      return
    }
    // 非 Windows：按进程组发信号（spec 里的 -TERM / -KILL 与下面一一对应）。
    const signal: NodeJS.Signals = spec.args[0] === '-KILL' ? 'SIGKILL' : 'SIGTERM'
    try {
      process.kill(-pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        /* 忽略：进程可能已退出 */
      }
    }
  }

  /** 让全部在途请求以同一原因失败（不触碰子进程）。 */
  private rejectAllPending(message: string): void {
    for (const p of Array.from(this.pending.values())) {
      clearTimeout(p.timer)
      p.reject(mcpError(message, 'transport'))
    }
    this.pending.clear()
    this.inflightByConv.clear()
  }

  // ── JSON-RPC 内核 ──────────────────────────────────────────────────────

  /** 登记一条在途调用的会话归属。 */
  private rememberInflight(conversationId: number | undefined, id: number): void {
    if (typeof conversationId !== 'number') return
    const ids = this.inflightByConv.get(conversationId) ?? new Set<number>()
    ids.add(id)
    this.inflightByConv.set(conversationId, ids)
  }

  /** 注销在途登记（resolve / reject / cancel / 子进程退出，全部路径都经这里）。 */
  private forgetInflight(conversationId: number | undefined, id: number): void {
    if (typeof conversationId !== 'number') return
    const ids = this.inflightByConv.get(conversationId)
    if (!ids) return
    ids.delete(id)
    if (ids.size === 0) this.inflightByConv.delete(conversationId)
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
    conversationId?: number,
    opts: { probe?: boolean } = {}
  ): Promise<unknown> {
    if (!this.child) return Promise.reject(mcpError('MCP 子进程未启动', 'transport'))
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.forgetInflight(conversationId, id)
        reject(
          mcpError(`MCP 调用超时：${method}（${timeoutMs}ms，已回收该服务进程）`, 'timeout')
        )
        // 超时说明 server 已不响应：立刻杀树回收资源，并交给上层重建。
        // 只 reject 不回收正是事故里「每重试一次就多一个 headless 浏览器」的成因。
        // 探测超时不触发重建（否则会陷入「重建→探测→再重建」循环），由调用方收尾。
        if (!opts.probe) this.failHard(`调用 ${method} 超时 ${timeoutMs}ms`)
      }, timeoutMs)

      // 统一经 settle* 出口：无论被响应、取消还是进程退出命中，
      // inflight 登记都随之清理，不会残留悬空 requestId。
      const settleResolve = (value: unknown): void => {
        this.pending.delete(id)
        this.forgetInflight(conversationId, id)
        resolve(value)
      }
      const settleReject = (error: Error): void => {
        this.pending.delete(id)
        this.forgetInflight(conversationId, id)
        reject(error)
      }

      this.pending.set(id, { resolve: settleResolve, reject: settleReject, timer })
      this.rememberInflight(conversationId, id)
      this.child!.stdin.write(`${payload}\n`, (err) => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          this.forgetInflight(conversationId, id)
          reject(mcpError(err.message, 'transport'))
        }
      })
    })
  }

  private notify(method: string, params: unknown): void {
    if (!this.child) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  /** 回应一条 server→client 请求。 */
  private respond(id: number | string, result: unknown): void {
    if (!this.child) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  /** 以错误收尾一条 server→client 请求（按 JSON-RPC 规范回，不能沉默）。 */
  private respondError(id: number | string, code: number, message: string): void {
    if (!this.child) return
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`
    )
  }

  /** stdout 是「一行一个 JSON」：按换行切分，余量留在 buffer。 */
  private onData(chunk: string): void {
    this.buffer += chunk
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line) this.handleLine(line)
    }
  }

  private handleLine(line: string): void {
    let msg: {
      id?: number | string
      method?: string
      result?: unknown
      error?: { message?: string }
    }
    try {
      msg = JSON.parse(line)
    } catch {
      return // 非 JSON 行（server 误写 stdout 的日志）忽略
    }

    // server → client 请求（同时带 method 与 id）。旧实现直接把它当通知丢掉，
    // 结果 server 的 listRoots() 永远等不到应答（挂到它自己的超时）—— 根同步因此失效。
    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      this.handleServerRequest(msg.id, msg.method)
      return
    }

    if (typeof msg.id !== 'number') return
    const p = this.pending.get(msg.id)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(msg.id)
    if (msg.error) p.reject(mcpError(msg.error.message ?? 'MCP 调用失败', 'rpc'))
    else p.resolve(msg.result)
  }

  /** server→client 请求分发：只实现 roots/list，其余按规范回 Method not found。 */
  private handleServerRequest(id: number | string, method: string): void {
    if (method === 'roots/list') {
      this.respond(id, { roots: this.currentRoots() })
      // 应答发出后 server 还要走一拍才会应用新根（applyMcpRoots → setWorkspaceRoots）。
      // 让等待方晚一拍再放行，避免紧接着发出的 tools/call 抢在应用之前到达。
      setTimeout(() => this.flushRootsWaiters(), 20)
      return
    }
    this.respondError(id, -32601, `Unsupported method: ${method}`)
  }

  /** 当前可读根，转成协议要求的 file:// URI 形式。 */
  private currentRoots(): Array<{ uri: string; name: string }> {
    const paths = this.rootsProvider?.() ?? []
    return paths.map((p) => ({ uri: pathToFileURL(p).href, name: basename(p) || p }))
  }

  private onExit(code: number | null): void {
    this.ready = false
    this.flushRootsWaiters()
    this.rejectAllPending(`MCP 子进程退出（code=${code}）`)
    const unexpected = !this.closed
    if (unexpected) console.warn(`[mcp:${this.label}] 子进程意外退出 code=${code}`)
    // 落盘留证据：终端输出在客户端关闭后就没了，而「进程为什么退出」只能靠这里。
    crashLog(
      `[mcp:${this.label}] child exit code=${code} unexpected=${unexpected}` +
        (unexpected && this.stderrTail.trim() ? `\n${this.stderrTail.trim()}` : '')
    )
  }

  private onError(err: Error): void {
    this.ready = false
    console.warn(`[mcp:${this.label}] 子进程错误: ${err.message}`)
    crashLog(`[mcp:${this.label}] child error: ${err.message}`)
  }
}