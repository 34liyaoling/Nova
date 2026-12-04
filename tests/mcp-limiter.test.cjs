const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

// rateLimit.ts 不依赖任何主进程模块：只用注入的时钟，可直接单测。
const { CallRateLimiter, PER_CONVERSATION_MAX_CALLS_PER_MINUTE, DEFAULT_MAX_CALLS_PER_MINUTE } = load(
  'src/main/mcp/rateLimit.ts',
  { path, os: require('node:os'), fs: require('node:fs') }
)

function make() {
  let nowMs = 0
  return {
    limiter: new CallRateLimiter(() => nowMs),
    advance: (ms) => {
      nowMs += ms
    }
  }
}

test('被拒绝的调用不消耗额度（两层都放行才记账）', () => {
  const h = make()
  // 打满会话层。
  for (let i = 0; i < PER_CONVERSATION_MAX_CALLS_PER_MINUTE; i++) {
    assert.equal(h.limiter.check('svc', 1, DEFAULT_MAX_CALLS_PER_MINUTE).ok, true)
  }
  // 再连打 5 次：每次都被会话层拒。
  for (let i = 0; i < 5; i++) {
    const r = h.limiter.check('svc', 1, DEFAULT_MAX_CALLS_PER_MINUTE)
    assert.equal(r.ok, false)
    assert.match(r.error, /该会话对 svc 服务的调用过于频繁/)
  }
  // 关键：那 5 次被拒的调用没有记进 server 层，否则另一个会话会被它们的余波拖死。
  assert.equal(h.limiter.callTimes.get('svc').length, PER_CONVERSATION_MAX_CALLS_PER_MINUTE)
  // 另一个会话仍有完整额度（只受 server 层总量约束）。
  assert.equal(h.limiter.check('svc', 2, DEFAULT_MAX_CALLS_PER_MINUTE).ok, true)
})

test('会话层比 server 层先拦下（跑偏的会话不拖累其它会话）', () => {
  const h = make()
  // 会话 1 打满 20 次后，server 层还剩 10 次额度，但会话 1 自己已经被拦。
  for (let i = 0; i < PER_CONVERSATION_MAX_CALLS_PER_MINUTE; i++) h.limiter.check('svc', 1, 30)
  const denied = h.limiter.check('svc', 1, 30)
  assert.equal(denied.ok, false)
  assert.match(denied.error, /20 次/)
  // 别的会话不受影响。
  assert.equal(h.limiter.check('svc', 9, 30).ok, true)
})

test('没有会话上下文时跳过会话层，只受 server 层约束', () => {
  const h = make()
  for (let i = 0; i < DEFAULT_MAX_CALLS_PER_MINUTE; i++) {
    assert.equal(h.limiter.check('svc', undefined, DEFAULT_MAX_CALLS_PER_MINUTE).ok, true)
  }
  const denied = h.limiter.check('svc', undefined, DEFAULT_MAX_CALLS_PER_MINUTE)
  assert.equal(denied.ok, false)
  assert.match(denied.error, /整体调用过于频繁（每分钟上限 30 次）/)
  // undefined / null / 空白串都不能被建成常驻 key。
  assert.equal(h.limiter.sessionCallTimes.size, 0)
  assert.equal(h.limiter.check('svc', null, DEFAULT_MAX_CALLS_PER_MINUTE).ok, false)
  assert.equal(h.limiter.sessionCallTimes.size, 0)
  assert.equal(h.limiter.check('svc', '  ', 30).ok, false)
  assert.equal(h.limiter.sessionCallTimes.size, 0)
})

test('60 秒后窗口重开', () => {
  const h = make()
  for (let i = 0; i < PER_CONVERSATION_MAX_CALLS_PER_MINUTE; i++) h.limiter.check('svc', 1, 30)
  assert.equal(h.limiter.check('svc', 1, 30).ok, false)

  h.advance(59_000)
  assert.equal(h.limiter.check('svc', 1, 30).ok, false, '未到 60s 仍应被拒')

  h.advance(1_001)
  assert.equal(h.limiter.check('svc', 1, 30).ok, true)
  assert.equal(h.limiter.sessionCallTimes.get('1#svc').length, 1)
  assert.equal(h.limiter.callTimes.get('svc').length, 1)
})

test('forgetServer 同时清掉 server 层与所有会话层（detach 回归锁）', () => {
  const h = make()
  h.limiter.check('svc', 1, 30)
  h.limiter.check('svc', 2, 30)
  h.limiter.check('other', 1, 30)
  assert.equal(h.limiter.callTimes.size, 2)
  assert.equal(h.limiter.sessionCallTimes.size, 3)

  h.limiter.forgetServer('svc')
  // server 层只有 svc 被清；other 原样保留。
  assert.deepEqual([...h.limiter.callTimes.keys()], ['other'])
  // 会话层只剩 other 的那条 —— 拆分前这里遍历的是 server 级 Map，
  // key 永远对不上，会话窗口一条都没被清掉（server 重启后旧会话额度仍是满的）。
  assert.deepEqual([...h.limiter.sessionCallTimes.keys()], ['1#other'])
})

test('forgetServer 不会误伤名字后缀相同的 server', () => {
  const h = make()
  h.limiter.check('svc', 1, 30)
  h.limiter.check('my-svc', 1, 30)
  h.limiter.forgetServer('svc')
  assert.deepEqual([...h.limiter.callTimes.keys()], ['my-svc'])
  assert.deepEqual([...h.limiter.sessionCallTimes.keys()], ['1#my-svc'])
})

test('reset 清空全部窗口', () => {
  const h = make()
  h.limiter.check('a', 1, 30)
  h.limiter.check('b', 2, 30)
  h.limiter.reset()
  assert.equal(h.limiter.callTimes.size, 0)
  assert.equal(h.limiter.sessionCallTimes.size, 0)
})
