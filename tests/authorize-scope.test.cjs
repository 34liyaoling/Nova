'use strict'
/**
 * 越界判定 + 「卡批准过就跳过二次询问」的回归测试。
 *
 * <p>用**真实文件系统**（临时目录）跑，因为这段逻辑的核心是 realpath 与相对路径解析，
 * mock 掉 fs 等于没测。</p>
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

/** 用真实实现，否则「敏感文件仍然要问」这条测不到东西。 */
const fileRules = load('src/main/sandbox/fileRules.ts', { os: require('node:os'), path })

/**
 * 拆分后的依赖链用**真实实现**加载：作用域解析、路径判定、命令扫描都是纯逻辑，
 * mock 掉等于没测。只有档位（policy）与确认框（confirm）需要注入，
 * 因为本用例要「控制问了几次、答了什么」。
 */
const scopeMod = load('src/main/workspace/scope.ts', {
  fs,
  'fs/promises': fs.promises,
  electron: { app: { getPath: () => path.join(os.tmpdir(), 'nova-auth-test') } },
  path
})
const scanMod = load('src/main/sandbox/scan.ts', {
  'fs/promises': fs.promises,
  os,
  path,
  '../workspace/scope': scopeMod
})
const scopeCheckMod = load('src/main/sandbox/scopeCheck.ts', {
  'fs/promises': fs.promises,
  path,
  '../workspace/scope': scopeMod
})

/**
 * @param {object} [opts]
 * @param {'strict'|'danger-only'|'never'} [opts.approval] 审批强度，默认 danger-only
 * @param {object} [opts.fileRules] 覆盖文件规则模块（用于构造 deny 场景）
 */
function harness(opts = {}) {
  const asked = []
  let approved = true
  let fileAccess = 'write'
  let approval = opts.approval ?? 'danger-only'
  const grants = []
  /** 原生「记住这次授权」对话框被弹了几次、答了什么。默认答「记住」。 */
  const persistBoxes = []
  let persistAnswer = opts.persistAnswer ?? true
  const mod = load(
    'src/main/sandbox/authorize.ts',
    {
      'fs/promises': fs.promises,
      fs,
      electron: {
        app: { getPath: () => path.join(os.tmpdir(), 'nova-auth-test') },
        BrowserWindow: { fromWebContents: () => null },
        dialog: {
          showMessageBox: async (_win, box) => {
            persistBoxes.push(box)
            return { response: persistAnswer ? 0 : 1 }
          }
        }
      },
      path,
      os,
      crypto: require('node:crypto'),
      './fileTurnSnapshots': {
        recordTurnSnapshot: () => {},
        registerFileTurnSnapshotHandlers: () => {},
        setTurnCommitListener: () => {},
        setTurnRootResolver: () => {}
      },
      './fileChangeUtils': { isTrackableStatus: () => false, parsePorcelainZ: () => [] },
      '../../shared/lineDiff': { countDiffLines: () => ({ additions: 0, deletions: 0 }) },
      '../../shared/codeLanguage': { languageForPath: () => 'text' },
      '../runtimes/env': { buildCommandEnv: () => ({}) },
      '../runtimes/commandHint': { detectRuntimeHint: () => null },
      '../runtimes/install': { installPython: async () => ({ ok: false }) },
      '../runtimes/layout': {
        runtimesRoot: () => 'D://rt',
        defaultRuntimesRoot: () => 'D://rt',
        invalidateRuntimesRoot: () => {},
        ensureRuntimesRoot: () => {}
      },
      '../runtimes/prefs': {
        loadRuntimePrefs: () => ({ rootDir: null, overrides: {} }),
        updateRuntimePrefs: () => ({ rootDir: null, overrides: {} })
      },
      '../runtimes/envBlock': { getEnvBlock: () => ({ text: '', hash: '' }) },
      '../runtimes/probe': { probeAll: () => ({}), invalidateProbe: () => {} },
      child_process: { exec: () => {}, execFile: () => {}, spawn: () => {} },
      '../../shared/types': {
        COMMAND_DENIED_PREFIX: '命令被拒绝',
        RULE_IMMUNE_TOOLS: ['run_command', 'delete_file'],
        isSafeCommandVerb: () => true
      },
      // 关键：**没有任何授权** —— 复现用户的环境
      './policy': {
        getFileAccess: () => fileAccess,
        getApprovalPolicy: () => approval,
        getLegacyPermission: () => 'standard',
        setLegacyPermission: () => {},
        setMode: () => ({}),
        getConfirmTimeoutSec: () => 120,
        setConfirmTimeoutSec: () => 120,
        getStatus: () => ({}),
        loadSandboxPolicy: () => {},
        hasGrant: () => false,
        addGrant: (root, kinds) => { grants.push({ root, kinds }); return [] },
        listGrants: () => [],
        revokeGrant: () => [],
        revokeAllGrants: () => [],
        listRules: () => [],
        upsertRule: () => [],
        removeRule: () => [],
        clearRules: () => [],
        splitLegacyPermission: () => ({ fileAccess: 'write', approvalPolicy: 'danger-only' }),
        addTargetDecision: () => {},
        targetDecisionOf: () => null,
        clearSessionDecisions: () => {},
        listDecisions: () => [],
        removeDecision: () => false,
        setMcpServerTrusted: () => false
      },
      './confirm': {
        askConfirm: async (_wc, payload) => {
          asked.push(payload)
          return { approved, expired: false }
        },
        newConfirmId: () => 'cid',
        registerSandboxConfirmIpc: () => {},
        cancelConfirmsFor: () => {}
      },
      './fileRules': opts.fileRules ?? fileRules,
      './scopeCheck': scopeCheckMod,
      './scan': scanMod,
      '../workspace/scope': scopeMod,
      '../sandbox/actionProfile': {
        actionKeyOf: () => 'k',
        commandVerbOf: () => null,
        isIrreversibleCommand: () => false
      },
      '../sandbox/approvalRegistry': {
        issueActionProfile: () => {},
        issuedProfileOf: () => null,
        registerApproval: () => false,
        takeApproval: () => null
      }
    },
    {}
  )
  return {
    authorize: mod.authorize,
    asked,
    grants,
    persistBoxes,
    setApproved: (v) => { approved = v },
    setFileAccess: (v) => { fileAccess = v },
    setApproval: (v) => { approval = v },
    setPersistAnswer: (v) => { persistAnswer = v }
  }
}

/** 一个「没被销毁」的假窗口：confirmPersistGrant 只查 isDestroyed，其余交给 mock。 */
const fakeWindow = { isDestroyed: () => false }

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nova-scope-root-'))
}

test('根外的写：必须弹越界框（这是非审批名单工具的唯一一道闸）', async () => {
  const h = harness()
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-outside', 'x.txt')

  await h.authorize(root, [{ target: outside, kind: 'write' }], null, null)
  assert.equal(h.asked.length, 1, '根外写必须问一次，不能静默通过')
  assert.equal(h.asked[0].reason, 'escape')
})

test('根外的读：不再打扰（产品决定 C）', async () => {
  const h = harness()
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-outside', 'y.txt')

  await h.authorize(root, [{ target: outside, kind: 'read' }], null, null)
  assert.equal(h.asked.length, 0, '读越界是常态，每换一个目录问一次只会训练盲点')
})

test('根外读密钥/凭据：仍然要问', async () => {
  const h = harness()
  const root = tmpRoot()
  for (const p of [
    path.join(os.tmpdir(), 'x', '.env'),
    path.join(os.tmpdir(), '.ssh', 'id_rsa'),
    path.join(os.tmpdir(), 'certs', 'server.pem'),
    path.join(os.tmpdir(), 'Chrome', 'Login Data')
  ]) {
    await h.authorize(root, [{ target: p, kind: 'read' }], null, null)
  }
  assert.equal(h.asked.length, 4, '敏感文件读一次就泄露，没有撤销可补救')
})

test('只读档下根外的读：仍然拒（「只读」的承诺是只看工作目录内）', async () => {
  const h = harness()
  h.setFileAccess('readonly')
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-outside', 'r.txt')

  await assert.rejects(
    () => h.authorize(root, [{ target: outside, kind: 'read' }], null, null),
    /只读|超出沙箱范围/
  )
  assert.equal(h.asked.length, 0, '只读档没有「可授权的空间」，问了也没意义')
})

test('根内的写：不弹框', async () => {
  const h = harness()
  const root = tmpRoot()
  await h.authorize(root, [{ target: path.join(root, 'a.txt'), kind: 'write' }], null, null)
  assert.equal(h.asked.length, 0)
})

test('卡上批准过的同一个目标：不再问第二次', async () => {
  const h = harness()
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-outside', 'z.txt')
  const profile = {
    kind: 'file',
    tool: 'write_file',
    verb: null,
    command: outside,
    cwd: root,
    targets: [{ path: outside, reason: 'out-of-scope' }],
    irreversible: false,
    effect: 'additive',
    basis: 'schema',
    key: 'k'
  }
  await h.authorize(root, [{ target: outside, kind: 'write' }], null, profile)
  assert.equal(h.asked.length, 0, '卡上已经写明这个路径，执行侧不该再问')
})

test('卡上没列出的新目标：仍然要问', async () => {
  const h = harness()
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-outside', 'w.txt')
  const other = path.join(os.tmpdir(), 'nova-scope-outside2', 'v.txt')
  const profile = {
    kind: 'file',
    tool: 'write_file',
    verb: null,
    command: outside,
    cwd: root,
    targets: [{ path: other, reason: 'out-of-scope' }],
    irreversible: false,
    effect: 'additive',
    basis: 'schema',
    key: 'k'
  }
  await h.authorize(root, [{ target: outside, kind: 'write' }], null, profile)
  assert.equal(h.asked.length, 1, '批 A 行 B 必须被拦住')
})

test('工作目录内的 .env 也要确认（规则看路径，不看在不在项目里）', async () => {
  const h = harness()
  const root = tmpRoot()
  const inside = path.join(root, '.env')
  fs.writeFileSync(inside, 'TOKEN=canary')

  await h.authorize(root, [{ target: inside, kind: 'read' }], null, null)
  assert.equal(h.asked.length, 1, '项目里的 .env 照样是密钥')
  assert.equal(h.grants.length, 0, '规则命中项不写目录授权：否则一次允许就永久放开了整个目录')
})

test('规则命中且被拒绝：抛错，且不写任何授权', async () => {
  const h = harness()
  h.setApproved(false)
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'x', 'server.pem')

  await assert.rejects(() => h.authorize(root, [{ target: outside, kind: 'read' }], null, null))
  assert.equal(h.grants.length, 0)
})

// ── 完全访问（approvalPolicy = never）：本地不再产生任何确认 ──────────────
//
// 「全部免确认」按字面实现：越界与「命令看不懂」都在本地放行。旧实现只免后端
// 逐次审批、越界仍弹框，与档位名称不符（用户反馈的直接原因）。

test('完全访问：根外写不再弹框，直接放行', async () => {
  const h = harness({ approval: 'never' })
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-outside', 'free.txt')

  const safe = await h.authorize(root, [{ target: outside, kind: 'write' }], null, null)
  assert.equal(h.asked.length, 0, '完全访问下不该再问越界')
  assert.equal(safe.length, 1)
  assert.ok(safe[0].includes('free.txt'), '必须返回解析后的真实路径给调用方执行')
  assert.equal(h.grants.length, 0, '既然不问，也就没有"允许后记住"这一步')
})

test('完全访问：工作目录内的 .env 不再弹框（ask 规则一并放行）', async () => {
  const h = harness({ approval: 'never' })
  const root = tmpRoot()
  const inside = path.join(root, '.env')
  fs.writeFileSync(inside, 'TOKEN=canary')

  await h.authorize(root, [{ target: inside, kind: 'read' }], null, null)
  assert.equal(h.asked.length, 0, '开发时改 .env 是常态，完全访问下再逐个确认等于档位没生效')
})

test('完全访问：静态推不出的命令（uncertain）不再弹框', async () => {
  const h = harness({ approval: 'never' })
  const root = tmpRoot()

  const safe = await h.authorize(
    root,
    [{ target: '%USERPROFILE%\\notes.txt', kind: 'command', uncertain: true }],
    null,
    null
  )
  assert.equal(h.asked.length, 0, '「命令无法校验」的确认框同样不该出现')
  assert.equal(safe[0], '%USERPROFILE%\\notes.txt')
})

test('完全访问：deny 规则仍然直接拒（拒绝不是授权，不需要任何人点）', async () => {
  const denyRules = {
    ...fileRules,
    matchFileRule: (target) =>
      String(target).includes('forbidden')
        ? { verdict: 'deny', rule: { id: 'p-test-deny', note: '测试拒绝位' } }
        : null
  }
  const h = harness({ approval: 'never', fileRules: denyRules })
  const root = tmpRoot()

  await assert.rejects(
    () => h.authorize(root, [{ target: path.join(root, 'forbidden.txt'), kind: 'write' }], null, null),
    /安全规则拒绝/,
    '用户显式写下的 deny 必须穿透档位生效（业界同口径：bypass 下 deny 依然拦截）'
  )
  assert.equal(h.asked.length, 0)
})

test('完全访问 + 只读档：写操作仍然拒（两维正交）', async () => {
  const h = harness({ approval: 'never' })
  h.setFileAccess('readonly')
  const root = tmpRoot()

  await assert.rejects(
    () => h.authorize(root, [{ target: path.join(root, 'a.txt'), kind: 'write' }], null, null),
    /只读/,
    '审批强度免掉的是"问不问"，免不掉"能不能写"'
  )
  assert.equal(h.asked.length, 0)
})

// ── 持久授权必须再过一次原生对话框（2026-12-06 安全审计） ──────────────
//
// 越界确认卡的回执由渲染层回传，被注入的渲染层可以自己回一句「同意」。若这一句
// 就直接落盘，「越界一次」会变成「这台机器上这个目录永久免问」—— 一次注入留下一个
// 跨会话的口子，且用户此后不会再被问第二次，连发现的机会都没有。所以落盘前必须
// 再过一次主进程原生对话框：那一步由系统绘制，注入代码点不到。

test('越界放行后：原生框选「记住」才写持久授权', async () => {
  const h = harness()
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-persist-a', 'x.txt')

  await h.authorize(root, [{ target: outside, kind: 'write' }], fakeWindow, null)

  assert.equal(h.asked.length, 1, '先过渲染层卡片')
  assert.equal(h.persistBoxes.length, 1, '落盘前必须再过一次原生框')
  assert.equal(h.grants.length, 1, '选了「记住」→ 写授权')
  assert.deepEqual(h.grants[0].kinds, ['write'])
})

test('越界放行后：原生框选「只这一次」→ 本次照常放行，但不写授权', async () => {
  const h = harness({ persistAnswer: false })
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-persist-b', 'x.txt')

  const safe = await h.authorize(root, [{ target: outside, kind: 'write' }], fakeWindow, null)

  assert.equal(h.grants.length, 0, '不能因为渲染层回了一句「同意」就永久放开目录')
  assert.equal(safe.length, 1, '本次操作不受影响：拒绝的只是「记住」')
})

test('拿不到窗口：不写持久授权（没有界面就没有授权，fail-closed）', async () => {
  const h = harness()
  const root = tmpRoot()
  const outside = path.join(os.tmpdir(), 'nova-scope-persist-c', 'x.txt')

  await h.authorize(root, [{ target: outside, kind: 'write' }], null, null)

  assert.equal(h.persistBoxes.length, 0)
  assert.equal(h.grants.length, 0)
})
