'use strict'
/**
 * SSE 事件分发的回归测试。
 *
 * <p>为什么先测这里：渲染层此前**零测试**，而 `routeEvent` 是整条流式链路的唯一入口 ——
 * 某个 case 写错，界面表现是「某个功能静默失效」（工具不执行、审批不弹、压缩提示不出现），
 * 从现象几乎无法反推回这一行。这里把每个事件到回调的对应关系逐条锁死。</p>
 *
 * <p>同时锁住一条历史事故：子代理的 `tool_calls` 曾经同时触发
 * `onAgentToolResult`，用一个还没有 success 字段的事件生成结果行，渲染成「失败」，
 * 等真正的 `agent_tool_result` 到达又追加一条成功行 —— 同一个 read_file 变成
 * 「一红一绿」两行，看起来像反复失败。</p>
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const sse = load('src/renderer/src/services/sse.ts', {
  '@/utils/constants': { API_BASE_URL: 'http://test.invalid/api' },
  '@/services/api': { refreshOnceForAuthRetry: async () => false },
  '@/services/tokenStore': { getAccessToken: () => null, getAuthGeneration: () => 0 },
  '@shared/types': {}
})

/** 收集所有回调调用，便于断言「谁被调了、谁没被调」。 */
function spy() {
  const calls = []
  const pick = (name) => (...args) => calls.push([name, ...args])
  const callbacks = {}
  for (const name of [
    'onContent', 'onReasoning', 'onToolCalls', 'onApproval', 'onApprovalExpired', 'onAskExpired',
    'onDone', 'onStarted', 'onError', 'onAgentQueued', 'onAgentStart', 'onAgentContent',
    'onAgentReasoning', 'onAgentToolCall', 'onAgentToolResult', 'onAgentToolExecute',
    'onAgentEnd', 'onAgentError', 'onCompactionStart', 'onCompaction', 'onServerToolResult'
  ]) {
    callbacks[name] = pick(name)
  }
  return { calls, callbacks, names: () => calls.map((c) => c[0]) }
}

test('主管正文 / 思考：进 onContent 与 onReasoning，并带出内容', () => {
  const s = spy()
  sse.routeEvent({ type: 'content', content: '你好' }, s.callbacks)
  sse.routeEvent({ type: 'reasoning', content: '想一想' }, s.callbacks)
  assert.deepEqual(s.calls, [['onContent', '你好'], ['onReasoning', '想一想']])
})

test('带 agentPath 的 content / reasoning 走子代理通道，不污染主管', () => {
  const s = spy()
  sse.routeEvent({ type: 'content', content: 'x', agentPath: 'a.b' }, s.callbacks)
  sse.routeEvent({ type: 'reasoning', content: 'y', agentPath: 'a.b' }, s.callbacks)
  assert.deepEqual(s.names(), ['onAgentContent', 'onAgentReasoning'])
})

test('主管 tool_calls 只触发 onToolCalls', () => {
  const s = spy()
  sse.routeEvent({ type: 'tool_calls', toolCallId: 't1', toolName: 'read_file' }, s.callbacks)
  assert.deepEqual(s.names(), ['onToolCalls'])
})

test('子代理 tool_calls：触发执行与占位，但绝不触发结果行（一红一绿的回归锁）', () => {
  const s = spy()
  sse.routeEvent(
    { type: 'tool_calls', toolCallId: 't2', toolName: 'read_file', agentPath: 'a.b' },
    s.callbacks
  )
  assert.deepEqual(s.names(), ['onAgentToolCall', 'onAgentToolExecute'])
  assert.ok(!s.names().includes('onAgentToolResult'))
})

test('server_tool_result 仅展示，不触发本地执行', () => {
  const s = spy()
  sse.routeEvent({ type: 'server_tool_result', toolName: 'web_search' }, s.callbacks)
  assert.deepEqual(s.names(), ['onServerToolResult'])
})

test('done 带出 summary 与 messageId；error 带出 message 与结构化 code', () => {
  const s = spy()
  sse.routeEvent({ type: 'done', summary: '完成', messageId: 42 }, s.callbacks)
  sse.routeEvent({ type: 'error', message: '超限', code: 'CONTEXT_OVERFLOW' }, s.callbacks)
  assert.deepEqual(s.calls[0], ['onDone', '完成', 42])
  assert.deepEqual(s.calls[1], ['onError', '超限', undefined, 'CONTEXT_OVERFLOW'])
})

test('审批两类事件：required 与 expired 分开，不能互相吞掉', () => {
  const s = spy()
  sse.routeEvent({ type: 'approval_required', toolCallId: 't3' }, s.callbacks)
  sse.routeEvent({ type: 'agent_request_approval', toolCallId: 't4' }, s.callbacks)
  sse.routeEvent({ type: 'agent_approval_expired', toolCallId: 't3' }, s.callbacks)
  assert.deepEqual(s.names(), ['onApproval', 'onApproval', 'onApprovalExpired'])
})

test('agent_ask_expired 走 onAskExpired，不误触审批过期（两者后端起因与前端收尾都不同）', () => {
  const s = spy()
  sse.routeEvent(
    { type: 'agent_ask_expired', toolCallId: 'ask1', askExpired: true },
    s.callbacks
  )
  assert.deepEqual(s.names(), ['onAskExpired'])
})

test('compaction_start 无参；compaction 带事件', () => {
  const s = spy()
  sse.routeEvent({ type: 'compaction_start' }, s.callbacks)
  sse.routeEvent({ type: 'compaction', compacted: true, foldedRounds: 2 }, s.callbacks)
  assert.deepEqual(s.calls[0], ['onCompactionStart'])
  assert.equal(s.calls[1][0], 'onCompaction')
  assert.equal(s.calls[1][1].foldedRounds, 2)
})

test('未知事件（含 tool_result）静默忽略，不误触发任何回调', () => {
  const s = spy()
  sse.routeEvent({ type: 'tool_result', toolName: 'x' }, s.callbacks)
  sse.routeEvent({ type: 'something_new_from_backend' }, s.callbacks)
  assert.deepEqual(s.calls, [])
})

test('只提供部分回调时不抛错（所有回调都是可选的）', () => {
  assert.doesNotThrow(() => {
    sse.routeEvent({ type: 'content', content: 'a' }, {})
    sse.routeEvent({ type: 'done', summary: 's' }, {})
    sse.routeEvent({ type: 'error', message: 'e' }, {})
  })
})

test('processSSELine：解析 data: 行并分发', () => {
  const s = spy()
  sse.processSSELine('data: {"type":"content","content":"流式前进"}', s.callbacks)
  assert.deepEqual(s.calls, [['onContent', '流式前进']])
})

test('processSSELine：非 data 行 / 空行 / [DONE] / 畸形 JSON 一律静默跳过', () => {
  const s = spy()
  sse.processSSELine('', s.callbacks)
  sse.processSSELine('event: ping', s.callbacks)
  sse.processSSELine('data: ', s.callbacks)
  sse.processSSELine('data: [DONE]', s.callbacks)
  sse.processSSELine('data: {"type":"content","conte', s.callbacks)
  assert.deepEqual(s.calls, [])
})

test('processSSELine：前半截畸形不会影响后续完整事件', () => {
  const s = spy()
  sse.processSSELine('data: {"type":"cont', s.callbacks)
  sse.processSSELine('data: {"type":"content","content":"完整"}', s.callbacks)
  assert.deepEqual(s.calls, [['onContent', '完整']])
})

test('processSSELine：回调抛错不得中断整条流，且必须留下日志', () => {
  // 回归锁：解析与分发曾经共用同一个 try。回调里一个 TypeError 会让这一帧内容
  // 凭空消失且无任何痕迹 —— 用户只看到「某个功能静默失效」，无法反推到这一行。
  const calls = []
  const callbacks = {
    onContent: (content) => {
      calls.push(content)
      if (content === '炸') throw new TypeError('callback boom')
    },
    onDone: (summary) => calls.push(`done:${summary}`)
  }
  const errors = []
  const originalError = console.error
  console.error = (...args) => errors.push(args)
  try {
    assert.doesNotThrow(() => {
      sse.processSSELine('data: {"type":"content","content":"炸"}', callbacks)
      sse.processSSELine('data: {"type":"content","content":"后续"}', callbacks)
      sse.processSSELine('data: {"type":"done","summary":"ok"}', callbacks)
    })
  } finally {
    console.error = originalError
  }
  // 抛错的那一帧之后，同一批数据里的事件必须继续被分发
  assert.deepEqual(calls, ['炸', '后续', 'done:ok'])
  assert.equal(errors.length, 1, '分发失败应记录一条日志')
  assert.match(String(errors[0][0]), /type=content/)
})
