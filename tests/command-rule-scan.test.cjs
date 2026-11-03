'use strict'
/**
 * 命令层规则扫描：`type .env` 这类把路径写在命令行里的写法，也必须受同一份规则约束。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const fileRules = load('src/main/sandbox/fileRules.ts', { os, path })

const mod = load(
  'src/main/ipc/fileHandlers.ts',
  {
    'fs/promises': fs.promises,
    fs,
    electron: { app: { getPath: () => path.join(os.tmpdir(), 'nova-cmdrule') } },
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
    '../sandbox/policy': {
      getFileAccess: () => 'write',
      getApprovalPolicy: () => 'danger-only',
      getLegacyPermission: () => 'standard',
      setLegacyPermission: () => {},
      setMode: () => ({}),
      getConfirmTimeoutSec: () => 120,
      setConfirmTimeoutSec: () => 120,
      getStatus: () => ({}),
      loadSandboxPolicy: () => {},
      hasGrant: () => false,
      addGrant: () => [],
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
      askConfirm: async () => ({ approved: true, expired: false }),
      newConfirmId: () => 'c',
      registerSandboxConfirmIpc: () => {},
      cancelConfirmsFor: () => {}
    },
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
    },
    '../sandbox/fileRules': fileRules
  },
  {}
)

const scan = (cmd, cwd = 'D://proj') => mod.findRulePathsInCommand(cmd, cwd)

test('type .env：裸文件名也要被抓到', () => {
  const hits = scan('type .env')
  assert.equal(hits.length, 1)
  assert.ok(hits[0].endsWith('.env'))
})

test('.env 的变体与带路径写法都能抓到', () => {
  assert.equal(scan('type .env.local').length, 1)
  assert.equal(scan('type D:/proj/.env').length, 1)
  assert.equal(scan('cat ./sub/.env').length, 1)
})

test('SSH 私钥：路径与文件名两种写法', () => {
  assert.ok(scan('type C:/Users/a/.ssh/id_rsa').length >= 1)
  assert.equal(scan('type id_rsa').length, 1)
})

test('证书类按扩展名命中', () => {
  assert.equal(scan('openssl x509 -in server.pem').length, 1)
})

test('普通命令不误伤', () => {
  for (const cmd of [
    'npm run build',
    'git status',
    'dir C://Windows',
    'echo hello',
    'node scripts/verify-bundle.mjs',
    'npm install express',
    'git commit -m "fix a/b"'
  ]) {
    assert.equal(scan(cmd).length, 0, `${cmd} 不该命中任何敏感规则`)
  }
})

test('URL 与纯开关不参与判定', () => {
  assert.equal(scan('curl https://example.com/.env').length, 0)
  assert.equal(scan('dir /s /q').length, 0)
})

test('含变量展开的推不出落点，交给扫描层处理', () => {
  assert.equal(scan('type %USERPROFILE%\\.env').length, 0)
})

test('换哪个命令读都一样：扫描看参数，不看命令名', () => {
  for (const cmd of [
    'cat .env',
    'type .env',
    'more .env',
    'Get-Content .env',
    'head -n 5 .env',
    'cat ".env"',
    'findstr TOKEN .env'
  ]) {
    assert.equal(scan(cmd).length, 1, `${cmd} 应该命中 .env`)
  }
})

test('已知的绕过写法：路径不以字面形式出现时扫不到（记录在案）', () => {
  // `git show HEAD:.env` 把路径藏在 rev:path 语法里，没有独立的路径 token
  assert.equal(scan('git show HEAD:.env').length, 0)
  // 环境变量已经是进程里的一份拷贝，没有文件路径
  assert.equal(scan('printenv').length, 0)
})
