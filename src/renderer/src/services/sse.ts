import { API_BASE_URL } from '@/utils/constants'
import { refreshOnceForAuthRetry } from '@/services/api'
import { getAccessToken, getAuthGeneration } from '@/services/tokenStore'
import type { SSEEvent, SendMessageRequest } from '@shared/types'

/** SSE 空闲超时：连续这么久没收到任何字节（含服务端 comment 心跳）即判定连接已死。
 *  必须大于服务端心跳间隔（15s），留出余量。 */
const SSE_IDLE_TIMEOUT_MS = 45000

// ---------------------------------------------------------------------------
// Callback type — all optional, called as events arrive over the stream
// ---------------------------------------------------------------------------

export interface SSECallbacks {
  onContent?: (content: string) => void
  onReasoning?: (content: string) => void
  onToolCalls?: (event: SSEEvent) => void
  onApproval?: (event: SSEEvent) => void
  /** 审批超时后端通知自动拒绝（agent_approval_expired），前端据此关闭滞留的审批弹窗。 */
  onApprovalExpired?: (event: SSEEvent) => void
  /**
   * 提问超时（agent_ask_expired）：后端已按最保守方案继续，前端据此收起提问浮层。
   *
   * <p>与审批过期的关键差别：提问的等待方是**前端的工具执行**（`ask_user` 挂在一个
   * Promise 上），所以除了收卡片还必须把那个 Promise 以「已超时」结束，且**不提交**结果。</p>
   */
  onAskExpired?: (event: SSEEvent) => void
  /**
   * 正常结束。`messageId` = 本轮回答落库后的 assistant 消息 id（后端 done 事件携带），
   * 供调用方在没有消息刷新时也能按 id 查到该轮用量。
   */
  onDone?: (summary: string, messageId?: number) => void
  /**
   * 回合开始（started）：携带本轮用户消息 id。
   * 渲染层据此让主进程把之后的内置文件工具写入归到该轮（本机文件快照）。
   */
  onStarted?: (event: SSEEvent) => void
  /**
   * 出错回调。`status` 为 HTTP 状态码（有响应时），供调用方按 402 等语义分支处理；
   * `code` 为后端 `error` 事件携带的结构化错误码（如 `CONTEXT_OVERFLOW`），
   * 仅在服务端明确给出时存在，网络/HTTP 层错误一律为 undefined。
   */
  onError?: (message: string, status?: number, code?: string) => void

  // ── 子代理 scoped 事件 ────────────────────────────────────────────
  /** 子代理已派发但仍在等并发槽位（agent_queued，后端在 acquire 之前发出）。 */
  onAgentQueued?: (event: SSEEvent) => void
  /** 子代理开始（agent_start，携带 agentPath/agentInstanceId/agentParentId/agentId/agentName/agentAvatar）。 */
  onAgentStart?: (event: SSEEvent) => void
  /** 子代理内流式正文（scoped content）。 */
  onAgentContent?: (event: SSEEvent) => void
  /** 子代理内流式思考（scoped reasoning）。 */
  onAgentReasoning?: (event: SSEEvent) => void
  /** 子代理内的一次工具调用（scoped tool_calls，尚无结果）。 */
  onAgentToolCall?: (event: SSEEvent) => void
  /** 子代理执行的工具结果（agent_tool_result）。 */
  onAgentToolResult?: (event: SSEEvent) => void
  /**
   * 子代理前端工具真实执行：带 agentPath 的 tool_calls 事件，除渲染卡片外
   * 还需执行本机工具并提交结果（复用主管的提交路径，后端按 toolCallId 定位子代理）。
   */
  onAgentToolExecute?: (event: SSEEvent) => void
  /** 子代理结束（agent_end，携带 summary）。 */
  onAgentEnd?: (event: SSEEvent) => void
  /** 子代理派发失败（sub_agent_error）。 */
  onAgentError?: (event: SSEEvent) => void
  /**
   * 上下文压缩真正开始（compaction_start）：只在越过水位、即将调压缩模型时下发，
   * 渲染层据此把「思考中…」换成「正在整理上下文…」，不阻塞、不需要用户确认。
   */
  onCompactionStart?: () => void
  /**
   * 压缩评估结束（compaction）：无论是否压缩成功都会下发，用于收掉上面的临时状态；
   * `compacted=true` 时携带回收 token 与折叠轮数，渲染层插入一条压缩提示。
   */
  onCompaction?: (event: SSEEvent) => void
  /**
   * 后端执行的工具结果（server_tool_result，如 web_search）：**仅展示**。
   * 后端已执行完毕，前端只据此渲染卡片，绝不再执行本地工具。
   */
  onServerToolResult?: (event: SSEEvent) => void
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

/**
 * Route a parsed SSEEvent to the appropriate callback.
 *
 * <p>导出是为了能被单测直接驱动（`tests/sse-event-routing.test.cjs`）：
 * 这里决定「哪种事件进哪个回调」，是本机工具执行、审批弹窗、压缩提示的共同入口，
 * 一旦某个 case 写错，界面表现为「某个功能静默失效」—— 最难从现象反推的一类问题。</p>
 */
export function routeEvent(event: SSEEvent, callbacks: SSECallbacks): void {
  switch (event.type) {
    case 'content':
      // scoped content（带 agentPath）→ 子代理正文；否则 → 主管正文
      if (event.agentPath) {
        callbacks.onAgentContent?.(event)
      } else {
        callbacks.onContent?.(event.content ?? '')
      }
      break
    case 'reasoning':
      if (event.agentPath) {
        callbacks.onAgentReasoning?.(event)
      } else {
        callbacks.onReasoning?.(event.content ?? '')
      }
      break
    case 'tool_calls':
    case 'tool_call':
      if (event.agentPath) {
        // 子代理前端工具：先落一条「执行中」占位行，再真实执行并提交（阶段2）。
        //
        // 这里**不能**调 onAgentToolResult：那会用一个还没有 success 字段的
        // tool_calls 事件去生成结果行（Boolean(undefined)=false），渲染成一条
        // 「失败」红行；等真正的 agent_tool_result 到达后又会追加一条绿行 ——
        // 同一个 read_file 变成「一红一绿」两行，看起来像反复失败。
        callbacks.onAgentToolCall?.(event)
        callbacks.onAgentToolExecute?.(event)
      } else {
        callbacks.onToolCalls?.(event)
      }
      break
    case 'started':
      callbacks.onStarted?.(event)
      break
    case 'compaction_start':
      callbacks.onCompactionStart?.()
      break
    case 'compaction':
      callbacks.onCompaction?.(event)
      break
    case 'agent_queued':
      callbacks.onAgentQueued?.(event)
      break
    case 'agent_start':
      callbacks.onAgentStart?.(event)
      break
    case 'agent_end':
      callbacks.onAgentEnd?.(event)
      break
    case 'agent_tool_result':
      callbacks.onAgentToolResult?.(event)
      break
    case 'server_tool_result':
      // 后端已执行的工具结果：仅渲染卡片，不触发任何本地执行。
      callbacks.onServerToolResult?.(event)
      break
    case 'sub_agent_error':
      callbacks.onAgentError?.(event)
      break
    case 'agent_request_approval':
    case 'approval_required':
      callbacks.onApproval?.(event)
      break
    case 'agent_approval_expired':
      callbacks.onApprovalExpired?.(event)
      break
    case 'agent_ask_expired':
      callbacks.onAskExpired?.(event)
      break
    case 'done':
      callbacks.onDone?.(event.summary ?? '', event.messageId)
      break
    case 'error':
      callbacks.onError?.(event.message ?? 'Unknown error', undefined, event.code)
      break
    // 'tool_result' events are informational — no dedicated callback
    default:
      break
  }
}

/**
 * Process a single SSE data line: strip the `data:` prefix and parse JSON.
 */
/**
 * 解析一行 SSE 文本并分发。非 `data:` 行、空行、`[DONE]` 与畸形 JSON 一律静默跳过 ——
 * 「跳过」而不是「抛错」是刻意设计：半包 JSON 在网络抖动时必然出现，抛错会中断整条流。
 */
export function processSSELine(line: string, callbacks: SSECallbacks): void {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('data:')) return

  const jsonStr = trimmed.slice(5).trim()
  if (!jsonStr || jsonStr === '[DONE]') return

  let event: SSEEvent
  try {
    event = JSON.parse(jsonStr) as SSEEvent
  } catch {
    // 半包或畸形 JSON —— 网络抖动时必然出现，跳过即可（抛错会中断整条流）。
    return
  }

  // 解析与分发**必须分开** catch。
  //
  // 合成一个 try 的后果：回调内部一旦抛错（某个 patch 撞上非法 state、事件字段缺失
  // 导致的 TypeError），这一帧内容就凭空消失，而且没有任何日志 —— 用户看到的是
  // 「某个功能静默失效」，从现象几乎无法反推到这一行。这里记录事件类型后继续消费
  // 后续事件：流本身是健康的，没有理由因为一帧渲染失败而丢掉整轮回答。
  try {
    routeEvent(event, callbacks)
  } catch (err) {
    console.error(
      `[sse] 事件分发失败，已跳过该帧（type=${String((event as { type?: unknown }).type)}）：`,
      err
    )
  }
}

// ---------------------------------------------------------------------------
// Core streaming function (reused by streamMessage and backtrack)
// ---------------------------------------------------------------------------

/**
 * POST to `url` with `body` and stream the `text/event-stream` response,
 * routing each `data:` line to the appropriate callback.
 *
 * Uses raw `fetch` (not `apiFetch`) because it reads a stream, not JSON.
 * Sends `Authorization: Bearer <accessToken>` from the token store.
 *
 * Supports `AbortSignal` for cancellation (stop generation).
 */
export async function streamSSE(
  url: string,
  body: unknown,
  callbacks: SSECallbacks,
  signal?: AbortSignal
): Promise<void> {
  let response: Response
  let refreshed = false
  const generation = getAuthGeneration()
  let requestAccessToken: string | null = null

  // 裸 fetch + Bearer token。401/403（长时间闲置导致 access token 过期）时续期一次再重试，
  // 对齐 apiFetch 的自动续期行为，避免流式聊天直接 401。
  while (true) {
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const accessToken = await getAccessToken()
      if (signal?.aborted || generation !== getAuthGeneration()) return
      requestAccessToken = accessToken
      if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal
      })
    } catch (err) {
      // Aborted before/during the fetch — not an error, just return
      if (isAbortError(err)) return
      callbacks.onError?.(err instanceof Error ? err.message : 'Failed to connect to server')
      return
    }

    if (response.ok) break

    if ((response.status === 401 || response.status === 403) && !refreshed) {
      // 续期核心（与 apiFetch 同一份）：刷新一次，失败即登出。
      // 此处不再自行 dispatchAuthLogout —— 核心已按「是否本来持有 refreshToken」
      // 决定是否广播 auth:session-expired（旧实现漏了这一分支，与普通请求不一致）。
      if (generation !== getAuthGeneration()) return
      const refreshedOnce = await refreshOnceForAuthRetry(requestAccessToken)
      if (refreshedOnce.ok) {
        refreshed = true
        continue // 重试一次
      }
    }

    let message = `Request failed: ${response.status}`
    try {
      const errorBody = await response.json()
      if (errorBody?.message) message = errorBody.message
    } catch {
      // Non-JSON error response
    }
    callbacks.onError?.(message, response.status)
    return
  }

  if (signal?.aborted || generation !== getAuthGeneration()) {
    await response.body?.cancel().catch(() => {})
    return
  }
  const stream = response.body
  if (!stream) {
    callbacks.onError?.('No response body received from server')
    return
  }

  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  // 终态标记：流**可能在没有 done / error 的情况下结束**——服务端的 async 请求超时
  // 会直接关掉响应（后端日志：SSE 超时 → AsyncRequestTimeoutException），此时前端若
  // 什么都不做，调用方会永远停在 waiting 态（气泡一直转圈、审批卡一直「等待中」、
  // 计时停不下来）。所以这里包一层，记录是否真的收到过终态事件。
  let sawTerminal = false

  // 空闲看门狗：后端把 SSE 容器超时设为 0（无上限），一旦 TCP 半开或服务端静默卡住，
  // reader.read() 会永远挂起，sawTerminal 兜底永不触发，UI 永久停在「等待中」。
  // 这里以「收到任意字节（含 :keepalive comment 心跳）即重置」为活跃信号，超时则取消 reader。
  let idleAborted = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const armIdleTimer = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      idleAborted = true
      reader.cancel().catch((): void => {})
    }, SSE_IDLE_TIMEOUT_MS)
  }

  const dispatch: SSECallbacks = {
    ...callbacks,
    onDone: (summary, messageId) => {
      sawTerminal = true
      callbacks.onDone?.(summary, messageId)
    },
    onError: (message, status, code) => {
      sawTerminal = true
      callbacks.onError?.(message, status, code)
    },
  }

  // Cancel the reader when the abort signal fires
  const onAbort = (): void => {
    reader.cancel().catch((): void => {})
  }
  signal?.addEventListener('abort', onAbort)

  try {
    // 进入循环前先起计时，防止服务端建连后彻底静默。
    armIdleTimer()

    while (true) {
      let chunk: { done: boolean; value?: Uint8Array }
      try {
        chunk = await reader.read()
      } catch (err) {
        // Aborted during read — return silently
        if (isAbortError(err)) return
        throw err
      }

      // 收到任意字节即重置空闲计时（含服务端 :keepalive comment 心跳帧）。
      armIdleTimer()

      const { done, value } = chunk
      if (done || !value) break

      // Decode the chunk and append to the line buffer
      buffer += decoder.decode(value, { stream: true })

      // Process all complete lines (terminated by \n).
      // Incomplete lines remain in the buffer for the next chunk.
      let newlineIndex: number
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        processSSELine(line, dispatch)
        // 业务终态（done / error）：立即收口，不再消费同一帧里剩余的行。
        if (sawTerminal) break
      }
      // 收到终态事件后主动结束读取：不能指望服务端立刻关连接，
      // 否则这条 HTTP 流与空闲看门狗会一直空转到超时。
      if (sawTerminal) break
    }

    // Flush the TextDecoder for any final bytes（终态已收到则丢弃残余缓冲，
    // 避免迟到行在收尾后再次派发）。
    if (!sawTerminal) {
      buffer += decoder.decode()

      // Process any remaining data in the buffer (last line without \n)
      if (buffer.trim()) {
        processSSELine(buffer, dispatch)
      }
    }
  } catch (err) {
    if (isAbortError(err)) return
    sawTerminal = true
    callbacks.onError?.(err instanceof Error ? err.message : 'Stream interrupted')
  } finally {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    signal?.removeEventListener('abort', onAbort)
    // 业务终态主动结束时服务端可能还开着连接：cancel 触发请求体中止，
    // 真正释放这条流（releaseLock 本身不关连接）。
    if (sawTerminal && !signal?.aborted) {
      reader.cancel().catch((): void => {})
    }
    reader.releaseLock()
  }

  // 正常读到流结束却没有终态事件 = 连接被中途关闭（最常见的成因就是服务端 async 超时）。
  // 用户主动中断（signal.aborted）不算异常，交由 cancelStream 自己收尾。
  // 空闲超时优先上报更具体的错误；否则回落到原有兜底。
  if (idleAborted) {
    callbacks.onError?.('连接空闲超时，已中断（服务器长时间无响应）')
  } else if (!sawTerminal && !signal?.aborted) {
    callbacks.onError?.('连接被中断，未收到结束信号')
  }
}

// ---------------------------------------------------------------------------
// Endpoint-specific wrapper
// ---------------------------------------------------------------------------

/**
 * Stream a chat message from POST /api/conversations/{id}/messages/stream.
 */
export async function streamMessage(
  conversationId: number,
  body: SendMessageRequest,
  callbacks: SSECallbacks,
  signal?: AbortSignal
): Promise<void> {
  const url = `${API_BASE_URL}/conversations/${conversationId}/messages/stream`
  return streamSSE(url, body, callbacks, signal)
}
