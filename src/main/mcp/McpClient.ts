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
    private readonly useShell = false
  ) {}

  get isReady(): boolean {
    return this.ready
  }

  /** 启动子进程并完成 initialize 握手；失败抛错，由上层降级处理。 */
  async start(): Promise<void> {
    this.child = spawn(this.command, this.useShell ? this.args.map(quoteForShell) : this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: this.useShell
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
    args: Record<string, unknown>
  ): Promise<{ text: string; isError: boolean }> {
    const res = (await this.request('tools/call', { name, arguments: args ?? {} })) as {
      content?: Array<{ type?: string; text?: string }>
      isError?: boolean
    }
    const text = (res?.content ?? [])
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text as string)
      .join('\n')
    return { text: text || '(空结果)', isError: Boolean(res?.isError) }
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
    try {
      this.child?.kill()
    } catch {
      /* 忽略：进程可能已退出 */
    }
    this.child = null
  }

  // ── JSON-RPC 内核 ──────────────────────────────────────────────────────

  private request(
    method: string,
    params: unknown,
    timeoutMs: number = DEFAULT_TIMEOUT_MS
  ): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error('MCP 子进程未启动'))
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP 调用超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child!.stdin.write(`${payload}\n`, (err) => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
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