'use strict'
/**
 * 流式回调工厂单测 —— SSE 事件到运行态的映射。
 *
 * <p>这 20 个回调以前埋在 chatStore 里（562 行），是渲染层最热也最没护栏的一段：
 * 任何一次映射写错，界面上表现为「内容丢了 / 卡片重复 / 幽灵运行中」，而 tsc 和
 * 现有测试都发现不了。搬进 `streamCallbacks.ts` 就是为了这里能直接喂事件、断言状态。</p>
 *
 * <p>夹具刻意不引 zustand：工厂的 `set`/`get` 是参数注入的，用二十行迷你 store 即可，
 * 测的是映射逻辑而不是 zustand 行为。</p>
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')
const { tick } = require('./helpers/load-ts.cjs')

function harness() {
  const dispatches = []
  const window = {
    nova: undefined,
    dispatchEvent: (event) => {
      dispatches.push(event.type)
      return true
    }
  }
  // 运行态现在是独立 store（runStore）。两个模块共用同一实例：代次与 runs 必须是同一份，
  // 否则守卫用例测不到真东西。
  const runState = load('src/renderer/src/stores/runState.ts', {}, { window })
  const runStore = load(
    'src/renderer/src/stores/runStore.ts',
    { zustand: require('zustand'), './runState': runState },
    { window }
  )
  const lifecycle = load('src/renderer/src/stores/turnLifecycle.ts', {}, { window })
  const conversationStore = {
    useConversationStore: {
      getState: () => ({
        currentConversation: null,
        compactionAnchor: null,
        setCompactionAnchor: () => {}
      })
    }
  }
  const scb = load(
    'src/renderer/src/stores/streamCallbacks.ts',
    {
      '@/services/tools': { executeAndSubmitTool: async () => ({ ok: true }) },
      '@/stores/conversationStore': conversationStore,
      './runState': runState,
      './runStore': runStore,
      './turnLifecycle': lifecycle
    },
    { window }
  )

  /** 工厂只从 chatStore 拿 `submitToolResult` 这一个动作，给个空壳即可。 */
  const chatApi = () => ({
    submitToolResult: () => Promise.resolve(),
    runs: runStore.useRunStore.getState().runs
  })
  const naved = []
  const make = (conversationId) =>
    scb.createStreamCallbacks(conversationId, chatApi, runState.getRunsEpoch(), (id) =>
      naved.push(id)
    )

  const runs = () => runStore.useRunStore.getState().runs
  return { runs, make, runState, runStore, dispatches, naved }
}

test('onContent：连续分片拼进同一个 text 步骤，不产生第二张卡', () => {
  const h = harness()
  const cb = h.make(7)

  cb.onContent('你好')
  cb.onContent('，世界')

  const steps = h.runs()[7].steps
  assert.equal(steps.length, 1, '两个分片必须落在同一个步骤里')
  assert.equal(steps[0].kind, 'text')
  assert.equal(steps[0].content, '你好，世界')
})

test('思考→正文→思考：顺序按到达顺序，且各自合并相邻分片', () => {
  const h = harness()
  const cb = h.make(1)

  cb.onReasoning('先想')
  cb.onReasoning('一会儿')
  cb.onContent('答案')
  cb.onReasoning('再补一句')

  const steps = h.runs()[1].steps
  assert.deepEqual(
    steps.map((s) => s.kind),
    ['thinking', 'text', 'thinking'],
    '正文之后到来的思考必须另起一块，不能接回第一块'
  )
  assert.equal(steps[0].content, '先想一会儿')
  assert.equal(steps[2].content, '再补一句')
})

test('代次守卫：resetAllRuns 之后迟到的写入一律丢弃，不得重建幽灵运行态', () => {
  const h = harness()
  const cb = h.make(3)

  cb.onContent('这一轮的内容')
  assert.equal(h.runs()[3].steps.length, 1)

  // 登出 / 会话过期：代次推进 + 运行态清空
  h.runState.bumpRunsEpoch()
  h.runStore.clearAllRuns()

  cb.onContent('迟到的分片')
  cb.onDone('', 42)

  assert.deepEqual(h.runs(), {}, '过期代次的写入必须被丢弃')
  assert.deepEqual(h.dispatches, [], '过期代次也不该再广播消息完成')
})

test('onDone：定格 done 态、暂存耗时、记下落库 id，并广播消息完成', async () => {
  const h = harness()
  const cb = h.make(5)

  cb.onStarted({ conversationId: 5, userMessageId: 11 })
  assert.deepEqual(h.naved, [5], 'started 是首条消息切页的信号')

  // 有运行起点才会结算耗时（先落一个运行态：onStarted 只登记归属，不建 runs 条目）
  cb.onContent('本轮正文')
  h.runs()[5].runStartedAt = Date.now() - 1200
  cb.onDone('', 99)
  await tick()

  const run = h.runs()[5]
  assert.equal(run.status, 'done')
  assert.equal(run.isStreaming, false)
  assert.equal(run.abortController, null)
  assert.equal(run.doneMessageId, 99, '落库 id 必须随终态存下，供按 id 查用量')
  assert.ok(run.pendingRunDurationMs >= 1000, '耗时按 runStartedAt 结算')
  assert.ok(h.dispatches.includes('chat:message-complete'))
})

test('onError：定格 error 态、保留结构化错误码、收起审批卡', () => {
  const h = harness()
  const cb = h.make(9)

  cb.onApproval({ toolCallId: 'c1', toolName: 'run_command', arguments: '{}' })
  cb.onError('上下文超限', 413, 'CONTEXT_OVERFLOW')

  const run = h.runs()[9]
  assert.equal(run.status, 'error')
  assert.equal(run.error, '上下文超限')
  assert.equal(run.errorStatus, 413)
  assert.equal(run.errorCode, 'CONTEXT_OVERFLOW', '错误码是「能否继续」的唯一依据，不能丢')
  assert.equal(run.pendingApproval, null, '出错后那张永远等不到的授权卡必须收起')
})

test('多会话并行：每个 conversationId 各持一份运行态，互不串味', () => {
  const h = harness()
  const a = h.make(101)
  const b = h.make(102)

  a.onContent('会话 A')
  b.onContent('会话 B')
  a.onContent(' 续写')

  assert.equal(h.runs()[101].steps[0].content, '会话 A 续写')
  assert.equal(h.runs()[102].steps[0].content, '会话 B')
})
