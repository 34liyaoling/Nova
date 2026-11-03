'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const projectRequire = createRequire(path.resolve(__dirname, '../package.json'))
const ts = projectRequire('typescript')
const { load, deferred, tick } = projectRequire('./tests/helpers/load-ts.cjs')

test('background conversation tools must retain their own selected project', async () => {
  const sourcePath = path.resolve(__dirname, '../src/main/ipc/fileHandlers.ts')
  const source = fs.readFileSync(sourcePath, 'utf8') + '\nexports.reviewSetProject = handleSetProject;\nexports.reviewRead = handleReadFile;\nexports.reviewBind = handleSetSessionWorkspace;\n'
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const reads = []
  const mocks = {
    'fs/promises': {
      mkdir: async () => {}, stat: async () => ({ isDirectory: () => true }),
      realpath: async p => p,
      readFile: async p => { reads.push(p); return 'mock content' }
    },
    fs: { existsSync: () => false },
    electron: { app: { getPath: () => 'D:\\mock-userdata' },
      BrowserWindow: { fromWebContents: () => null }, dialog: {}, ipcMain: {} },
    path: require('node:path'), os: require('node:os'), crypto: require('node:crypto'),
    child_process: {},
    // 按轮的文件快照：本测试只关心项目根绑定，快照侧给空实现（真实实现单独在
    // fileTurnSnapshots.ts，不参与本用例的路径解析）。
    './fileTurnSnapshots': {
      recordTurnSnapshot: () => {},
      registerFileTurnSnapshotHandlers: () => {},
      setTurnCommitListener: () => {}
    },
    // 纯函数（porcelain 解析）已抽到独立模块，单独有单测；本用例只关心项目根绑定。
    './fileChangeUtils': {
      isTrackableStatus: () => true,
      parsePorcelainZ: () => []
    },
    // 行级 diff 与渲染层共用同一份实现，这里给最小实现即可。
    '../../shared/lineDiff': {
      countDiffLines: () => ({ additions: 0, deletions: 0 })
    },
    // 扩展名 → highlight.js 语言，主进程只用来打标签，本用例给最小实现。
    '../../shared/codeLanguage': {
      languageForPath: () => 'text'
    },
    // 沙箱策略与确认框已从 fileHandlers 抽成独立模块（权限状态是跨 IPC 面的横切
    // 关注点，继续内联会让工具实现与授权状态互相缠绕）。本用例只验证「会话绑定
    // 自己的项目根」，所以策略一律给"可写 + 标准审批"，确认框一律判拒 ——
    // 被测路径都在根内，不会走到确认分支。
    '../sandbox/policy': {
      getFileAccess: () => 'write',
      getApprovalPolicy: () => 'danger-only',
      getLegacyPermission: () => 'standard',
      setLegacyPermission: () => {},
      setMode: () => ({}),
      getConfirmTimeoutSec: () => 120,
      setConfirmTimeoutSec: () => 120,
      getStatus: () => ({
        fileAccess: 'write',
        approvalPolicy: 'danger-only',
        permission: 'standard',
        confirmTimeoutSec: 120,
        minConfirmTimeoutSec: 10,
        maxConfirmTimeoutSec: 600,
        grants: [],
        rules: []
      }),
      loadSandboxPolicy: () => {},
      addGrant: () => [],
      hasGrant: () => false,
      listGrants: () => [],
      revokeGrant: () => [],
      revokeAllGrants: () => [],
      upsertRule: () => [],
      removeRule: () => [],
      clearRules: () => [],
      listRules: () => [],
      // v5 决策库：会话级目标记忆取代了原来的 uncertainMemory。
      addTargetDecision: () => {},
      targetDecisionOf: () => null,
      clearSessionDecisions: () => {},
      splitLegacyPermission: () => ({ fileAccess: 'write', approvalPolicy: 'danger-only' })
    },
    '../sandbox/confirm': {
      askConfirm: async () => false,
      newConfirmId: () => 'test-confirm',
      registerSandboxConfirmIpc: () => {},
      cancelConfirmsFor: () => {}
    },
    // 审批统一化：画像与批准登记表。本用例验证的是「会话绑定自己的根」，
    // 不经过审批卡，所以登记表恒为空 —— 执行侧行为与改造前一致。
    '../sandbox/fileRules': { matchFileRule: () => null },
    '../sandbox/actionProfile': {
      actionKeyOf: () => 'test-action-key',
      commandVerbOf: () => null,
      isIrreversibleCommand: () => false
    },
    '../sandbox/approvalRegistry': {
      issueActionProfile: () => {},
      registerApproval: () => false,
      takeApproval: () => null
    },
    // 运行时探测/注入是纯本地读取与 env 拼装，不参与会话绑定自己的项目根这条断言，
    // 因此给最小空实现（真实逻辑由 Electron 侧集成验证，不在本用例范围）。
    '../runtimes/env': { buildCommandEnv: () => ({}) },
    '../runtimes/envBlock': { getEnvBlock: () => ({ text: '', hash: '' }) },
    '../runtimes/probe': { probeAll: () => ({}) },
    '../runtimes/commandHint': { detectRuntimeHint: () => null },
    '../runtimes/install': { installPython: async () => ({ ok: false, code: 'INSTALL_FAILED', message: 'test' }) },
    '../runtimes/layout': {
      runtimesRoot: () => 'D:\\mock-runtimes',
      defaultRuntimesRoot: () => 'D:\\mock-runtimes',
      invalidateRuntimesRoot: () => {},
      ensureRuntimesRoot: () => {}
    },
    '../runtimes/prefs': {
      loadRuntimePrefs: () => ({ rootDir: null, overrides: {} }),
      updateRuntimePrefs: () => ({ rootDir: null, overrides: {} })
    },
    // 免疫清单从 shared 收口后成为运行时值导入，测试加载器需要一份 mock
    // 合并后 shared/types 同时承载三类被 fileHandlers 实际引用的常量/判定，
    // 缺任意一个都会抛 Unexpected dependency：
    // - COMMAND_DENIED_PREFIX：拒绝命令时给模型的前缀（本地新增）
    // - RULE_IMMUNE_TOOLS / isSafeCommandVerb：审批免疫清单与安全动词判定（主干新增）
    '../../shared/types': {
      COMMAND_DENIED_PREFIX: '命令被拒绝',
      RULE_IMMUNE_TOOLS: ['run_command', 'delete_file'],
      isSafeCommandVerb: () => true
    }
  }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', compiled)(name => {
    if (!Object.hasOwn(mocks, name)) throw new Error('Unexpected dependency ' + name)
    return mocks[name]
  }, mod, mod.exports)
  const event = { sender: {} }
  await mod.exports.reviewSetProject(event, 'D:\\project-A')
  await mod.exports.reviewRead(event, 'src\\config.ts', 101)
  // Actual selectConversation synchronizes project B through the same set-project IPC.
  await mod.exports.reviewSetProject(event, 'D:\\project-B')
  const result = await mod.exports.reviewRead(event, 'src\\config.ts', 101)
  console.log('conversation 101 reads:', reads, 'success:', result.success)
  assert.equal(reads[1], reads[0], 'Conversation A must retain project A after switching the UI to project B')
  await mod.exports.reviewBind(event, 202)
  await mod.exports.reviewRead(event, 'src\\config.ts', 202)
  assert.equal(reads[2], 'D:\\project-B\\src\\config.ts')
  await mod.exports.reviewRead(event, 'src\\config.ts', 101)
  assert.equal(reads[3], reads[0])
  const unscoped = await mod.exports.reviewRead(event, 'src\\config.ts')
  assert.equal(unscoped.success, false)
  await mod.exports.reviewBind(event, 303, null)
  await mod.exports.reviewRead(event, 'src\\config.ts', 303)
  assert.match(reads[4], /work-mode-projects[\\/]303[\\/]/)
  await mod.exports.reviewBind(event, 101, null)
  await mod.exports.reviewRead(event, 'src\\config.ts', 101)
  assert.match(reads[5], /work-mode-projects[\\/]101[\\/]/)

})

test('late conversation list responses must not restore a previous account after reset', async () => {
  const oldResponse = deferred()
  const constants = { API_BASE_URL: 'https://test.invalid/api', DEFAULTS: { PAGE_SIZE: 20 },
    STORAGE_KEYS: { ACCESS_TOKEN: 'access', REFRESH_TOKEN: 'refresh' } }
  const window = { nova: { isElectron: true, tokenStore: {
    getAccess: async () => 'old-access', getRefresh: async () => 'old-refresh', replace: async () => {}
  } }, dispatchEvent: () => {} }
  const globals = { window, fetch: () => oldResponse.promise }
  const tokens = load('src/renderer/src/services/tokenStore.ts', { '@/utils/constants': constants }, globals)
  const api = load('src/renderer/src/services/api.ts', { '@/utils/constants': constants, './tokenStore': tokens }, globals)
  const conversations = load('src/renderer/src/services/conversation.ts', {
    '@/utils/constants': constants, './api': api, './sse': {}
  }, globals)
  const store = load('src/renderer/src/stores/conversationStore.ts', {
    zustand: projectRequire('zustand'),
    '@/services/conversation': conversations,
    '@/utils/constants': constants,
    '@/utils/runDuration': {}, '@/stores/workspaceStore': {},
    '@/services/api': api
  }).useConversationStore
  const pending = store.getState().loadConversations()
  await tick()
  await tokens.clearTokens()
  store.getState().reset()
  await tokens.setTokens('new-account-access', 'new-account-refresh')
  oldResponse.resolve(new Response(JSON.stringify([{ id: 101, title: 'Previous account private task', userId: 1 }]), {
    headers: { 'Content-Type': 'application/json' }
  }))
  await pending
  console.log('list after account reset:', store.getState().conversations)
  assert.deepEqual(store.getState().conversations, [], 'Old account responses must stay discarded after reset')
})
