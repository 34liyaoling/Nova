'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load, tick } = require('./helpers/load-ts.cjs')

/**
 * McpClient 的生命周期语义：
 * - 两阶段终止（先温和、500ms 后仍存活才强杀，调用方不等待）；
 * - 重建后的半开探测（只放行 1 个探测，失败后快速失败，其它调用最多等 3 秒）。
 */
const {
  buildKillCommand,
  isChildAlive,
  scheduleForceKill,
  HalfOpenGate,
  KILL_GRACE_MS,
  RESTART_WAIT_MS
} = load('src/main/mcp/McpClient.ts', {
  child_process: require('node:child_process'),
  path: require('node:path'),
  url: require('node:url'),
  // 诊断落盘在单测里不需要真实写文件：给个空实现，避免污染 %TEMP%。
  '../log': { crashLog: () => {} }
})

/** 假时钟：记录定时器，测试手动推进，避免真的等待。 */
function fakeClock() {
  let now = 0
  const timers = []
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const handle = {
        fn,
        ms,
        fired: false,
        unrefCalled: false,
        unref() {
          this.unrefCalled = true
        }
      }
      timers.push(handle)
      return handle
    },
    clearTimeout: (handle) => {
      if (handle) handle.cleared = true
    },
    advance(ms) {
      now += ms
      for (const t of timers) {
        if (!t.fired && !t.cleared && t.ms <= ms) {
          t.fired = true
          t.fn()
        }
      }
    },
    timers
  }
}

// ── Task 7：两阶段终止 ───────────────────────────────────────────────────

test('buildKillCommand: win32 温和不带 /F，强杀带 /F', () => {
  const soft = buildKillCommand(4321, false, 'win32')
  assert.equal(soft.cmd, 'taskkill')
  assert.deepEqual(soft.args, ['/PID', '4321', '/T'])
  assert.equal(soft.args.includes('/F'), false)

  const hard = buildKillCommand(4321, true, 'win32')
  assert.equal(hard.cmd, 'taskkill')
  assert.deepEqual(hard.args, ['/PID', '4321', '/T', '/F'])
})

test('buildKillCommand: linux 温和 TERM、强杀 KILL，且都作用于进程组', () => {
  const soft = buildKillCommand(4321, false, 'linux')
  assert.deepEqual(soft.args, ['-TERM', '-4321'])

  const hard = buildKillCommand(4321, true, 'linux')
  assert.deepEqual(hard.args, ['-KILL', '-4321'])
  assert.notDeepEqual(soft.args, hard.args)
})

test('两阶段终止：进程仍存活时 500ms 后才强杀同一 PID', () => {
  const clock = fakeClock()
  const child = { exitCode: null, killed: false }
  const killed = []

  scheduleForceKill(child, 777, (pid) => killed.push(pid), KILL_GRACE_MS, clock.setTimeout)

  // 第一步（温和终止）已经发出，但此刻还没有强杀。
  assert.deepEqual(killed, [])
  assert.equal(clock.timers.length, 1)
  assert.equal(clock.timers[0].ms, 500)
  assert.equal(clock.timers[0].unrefCalled, true, '定时器必须 unref，不阻塞调用方/退出')

  clock.advance(500)
  assert.deepEqual(killed, [777])
})

test('两阶段终止：进程在 500ms 内已退出则不再强杀', () => {
  const clock = fakeClock()
  const child = { exitCode: null, killed: false }
  const killed = []

  scheduleForceKill(child, 778, (pid) => killed.push(pid), KILL_GRACE_MS, clock.setTimeout)
  // 进程在宽限期内自行退出。
  child.exitCode = 0
  clock.advance(500)

  assert.deepEqual(killed, [], '已退出的进程不应再收到强杀')
  assert.equal(isChildAlive(child), false)
})

// ── Task 4：重建半开探测 ─────────────────────────────────────────────────

test('半开期间只放行 1 个探测调用，其余等待到探测成功后才继续', async () => {
  const clock = fakeClock()
  const gate = new HalfOpenGate('svc', clock)
  gate.beginRestart()
  gate.finishRestart()

  const first = await gate.enter()
  assert.equal(first.probe, true, '第一个调用是探测')

  let secondSettled = false
  const second = gate.enter().then((r) => {
    secondSettled = true
    return r
  })
  await tick()
  assert.equal(secondSettled, false, '探测未落定前第二个调用必须等待')
  assert.equal(clock.timers.length, 1, '等待用 Promise + 定时器，不忙等')
  assert.equal(clock.timers[0].ms, RESTART_WAIT_MS)

  gate.probeSucceeded()
  const secondResult = await second
  assert.equal(secondResult.probe, false, '探测成功后其余调用正常放行')
  assert.equal(gate.current, 'ready')
  assert.equal(clock.timers[0].cleared, true, '状态恢复后要清掉超时定时器')
})

test('探测失败后保持不可用，后续调用立即拿到可读失败', async () => {
  const clock = fakeClock()
  const gate = new HalfOpenGate('svc', clock)
  gate.beginRestart()
  gate.finishRestart()

  assert.equal((await gate.enter()).probe, true)
  gate.probeFailed()
  assert.equal(gate.current, 'failed')

  const before = clock.timers.length
  await assert.rejects(
    () => gate.enter(),
    /MCP 服务「svc」重建失败，暂不可用/
  )
  assert.equal(clock.timers.length, before, '失败态快速失败，不再注册等待定时器')
})

test('重建期间等待满 3 秒超时，返回可读失败（假时钟，不真等）', async () => {
  const clock = fakeClock()
  const gate = new HalfOpenGate('svc', clock)
  gate.beginRestart()

  let error = null
  const pending = gate.enter().catch((e) => {
    error = e
  })
  await tick()
  assert.equal(clock.timers.length, 1)
  assert.equal(clock.timers[0].ms, RESTART_WAIT_MS)

  clock.advance(RESTART_WAIT_MS)
  await pending
  assert.ok(error instanceof Error)
  assert.match(error.message, /MCP 服务「svc」正在重建，等待超时，本次未执行/)
})

test('3 秒内重建完成则等待中的调用继续执行（成为探测）', async () => {
  const clock = fakeClock()
  const gate = new HalfOpenGate('svc', clock)
  gate.beginRestart()

  const pending = gate.enter()
  await tick()
  gate.finishRestart()

  assert.deepEqual(await pending, { probe: true })
})
