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

function harness() {
  const asked = []
  let approved = true
  let fileAccess = 'write'
  const grants = []
  const mod = load(
    'src/main/ipc/fileHandlers.ts',
    {
      'fs/promises': fs.promises,
      fs,
      electron: { app: { getPath: () => path.join(os.tmpdir(), 'nova-auth-test') } },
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
      '../sandbox/policy': {
        getFileAccess: () => fileAccess,
        getApprovalPolicy: () => 'danger-only',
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
      '../sandbox/confirm': {
        askConfirm: async (_wc, payload) => {
          asked.push(payload)
          return { approved, expired: false }
        },
        newConfirmId: () => 'cid',
        registerSandboxConfirmIpc: () => {},
        cancelConfirmsFor: () => {}
      },
      '../sandbox/fileRules': fileRules,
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
    setApproved: (v) => { approved = v },
    setFileAccess: (v) => { fileAccess = v }
  }
}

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
