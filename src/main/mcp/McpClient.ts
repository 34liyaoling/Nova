import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'

/** tools/list 返回的工具描述（最小集）。 */
export interface McpToolDef {
  name: string
  description?: string
  /** 工具的 JSON Schema（MCP 字段名 inputSchema）。 */
  inputSchema?: Record<string, unknown>
}

/** 一次进行中的 JSON-RPC 请求。 */
interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** MCP 协议版本（与 server 协商用）。 */
const PROTOCOL_VERSION = '2024-11-05'
/** 普通调用超时：桌面操作/搜索类工具可能较慢，给足余量。 */
const DEFAULT_TIMEOUT_MS = 30_000
/** 初始化超时：首次启动 server 可能要装依赖，放长。 */
const INIT_TIMEOUT_MS = 120_000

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
 * 只实现我们需要的三条：`initialize` / `tools/list` / `tools/call`。
 * server→client 的请求（如 sampling/roots）不实现，按通知忽略——MCP 允许客户端
 * 只声明自己支持的能力（initialize 里 capabilities 传空）。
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
  private buffer = ''
  private ready = false
  private closed = false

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
    private readonly cwd?: string
  ) {}

  get isReady(): boolean {
    return this.ready
  }

  /** 启动子进程并完成 initialize 握手；失败抛错，由上层降级处理。 */
  async start(): Promise<void> {
    this.child = spawn(this.command, this.useShell ? this.args.map(quoteForShell) : this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: this.useShell,
      cwd: this.cwd
    })
    this.child.stdout.setEncoding('utf-8')
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk))
    // server 常把启动日志写 stderr：只记录，不参与协议解析。
    this.child.stderr.setEncoding('utf-8')
    this.child.stderr.on('data', (chunk: string) => {
      const text = String(chunk).trim()
      if (text) console.warn(`[mcp:${this.label}] ${text}`)
    })
    this.child.on('exit', (code) => this.onExit(code))
    this.child.on('error', (err) => this.onError(err))

    await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'nova', version: '1.0.1' }
      },
      INIT_TIMEOUT_MS
    )
    // 握手第二步是「通知」，无 id、不需要响应。
    this.notify('notifications/initialized', {})
    this.ready = true
  }

  async listTools(): Promise<McpToolDef[]> {
    const res = (await this.request('tools/list', {})) as { tools?: McpToolDef[] }
    return Array.isArray(res?.tools) ? res.tools : []
  }

  /** 调用一个 MCP 工具，返回拼接后的文本内容。 */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    conversationId?: number
  ): Promise<{ text: string; isError: boolean }> {
    const res = (await this.request(
      'tools/call',
      { name, arguments: args ?? {} },
      DEFAULT_TIMEOUT_MS,
      conversationId
    )) as {
      content?: Array<{ type?: string; text?: string }>
      isError?: boolean
    }
    const text = (res?.content ?? [])
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text as string)
      .join('\n')
    return { text: text || '(空结果)', isError: Boolean(res?.isError) }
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

  /** 关闭子进程并让所有在途请求失败。 */
  stop(): void {
    this.closed = true
    this.ready = false
    for (const p of Array.from(this.pending.values())) {
      clearTimeout(p.timer)
      p.reject(new Error('MCP 连接已关闭'))
    }
    this.pending.clear()
    this.inflightByConv.clear()
    try {
      this.child?.kill()
    } catch {
      /* 忽略：进程可能已退出 */
    }
    this.child = null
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
    conversationId?: number
  ): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error('MCP 子进程未启动'))
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.forgetInflight(conversationId, id)
        reject(new Error(`MCP 调用超时：${method}`))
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
          reject(err)
        }
      })
    })
  }

  private notify(method: string, params: unknown): void {
    if (!this.child) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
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
    let msg: { id?: number; result?: unknown; error?: { message?: string } }
    try {
      msg = JSON.parse(line)
    } catch {
      return // 非 JSON 行（server 误写 stdout 的日志）忽略
    }
    if (typeof msg.id !== 'number') return
    const p = this.pending.get(msg.id)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message ?? 'MCP 调用失败'))
    else p.resolve(msg.result)
  }

  private onExit(code: number | null): void {
    this.ready = false
    for (const p of Array.from(this.pending.values())) {
      clearTimeout(p.timer)
      p.reject(new Error(`MCP 子进程退出（code=${code}）`))
    }
    this.pending.clear()
    if (!this.closed) console.warn(`[mcp:${this.label}] 子进程意外退出 code=${code}`)
  }

  private onError(err: Error): void {
    this.ready = false
    console.warn(`[mcp:${this.label}] 子进程错误: ${err.message}`)
  }
}