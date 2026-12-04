'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const projectRequire = createRequire(path.resolve(__dirname, '../package.json'))
const { load, deferred, tick } = projectRequire('./tests/helpers/load-ts.cjs')

/**
 * 「后台会话的工具必须保留自己绑定的项目根」。
 *
 * <p>拆分后这条语义横跨两个模块：`workspace/handlers.ts` 负责改写根
 * （set-project / bind），`tools/fileOps.ts` 负责按根读文件。两者通过
 * `workspace/scope.ts` 的**同一份状态**相连 —— 本用例正是要验证这层连接
 * 没有因为拆文件而断掉（如果各自持有一份根，这里会立刻读到错目录）。</p>
 */
test('background conversation tools must retain their own selected project', async () => {
  const reads = []
  const fsPromises = {
    mkdir: async () => {},
    stat: async () => ({ isDirectory: () => true }),
    realpath: async (p) => p,
    readFile: async (p) => {
      reads.push(p)
      return 'mock content'
    },
    readdir: async () => [],
    writeFile: async () => {},
    open: async () => {
      throw new Error('not used in this case')
    }
  }
  const os = require('node:os')
  const policyMock = {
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
    addTargetDecision: () => {},
    targetDecisionOf: () => null,
    clearSessionDecisions: () => {},
    splitLegacyPermission: () => ({ fileAccess: 'write', approvalPolicy: 'danger-only' })
  }
  const confirmMock = {
    askConfirm: async () => ({ approved: false, expired: false }),
    newConfirmId: () => 'test-confirm',
    registerSandboxConfirmIpc: () => {},
    cancelConfirmsFor: () => {}
  }
  const electronMock = {
    app: { getPath: () => 'D:\\mock-userdata' },
    BrowserWindow: { fromWebContents: () => null },
    dialog: {},
    ipcMain: {}
  }
  const commonMock = {
    safeExecute: async (fn) => {
      try {
        const data = await fn()
        return { success: true, data }
      } catch (e) {
        return { success: false, error: e instanceof Error ? e.message : String(e) }
      }
    },
    validateNonEmptyString: (v) => (typeof v === 'string' && v ? null : '必须是非空字符串'),
    decodeFileText: (buf) => buf.toString('utf8'),
    isLikelyBinary: () => false,
    clampOutput: (t) => t,
    decodeOutput: (b) => (b ? b.toString('utf8') : ''),
    MAX_READ_CHARS: 40000
  }
  const sharedTypesMock = {
    COMMAND_DENIED_PREFIX: '命令被拒绝',
    RULE_IMMUNE_TOOLS: ['run_command', 'delete_file'],
    isSafeCommandVerb: () => true
  }

  // 1) 作用域：唯一的状态来源（手选根 + 按会话根）
  const scopeMod = load('src/main/workspace/scope.ts', {
    fs: { mkdirSync: () => {} },
    'fs/promises': fsPromises,
    electron: electronMock,
    path
  })
  // 2) 路径判定与命令扫描：真实现（纯逻辑，mock 掉等于没测）
  const scopeCheckMod = load('src/main/sandbox/scopeCheck.ts', {
    'fs/promises': fsPromises,
    path,
    '../workspace/scope': scopeMod
  })
  const scanMod = load('src/main/sandbox/scan.ts', {
    'fs/promises': fsPromises,
    os,
    path,
    '../workspace/scope': scopeMod
  })
  // 3) 授权：真实现 + 放行的档位（被测路径都在根内，不会走到确认分支）
  const authorizeMod = load('src/main/sandbox/authorize.ts', {
    electron: electronMock,
    '../../shared/types': sharedTypesMock,
    './policy': policyMock,
    './confirm': confirmMock,
    './fileRules': { matchFileRule: () => null },
    './scopeCheck': scopeCheckMod,
    './scan': scanMod,
    '../workspace/scope': scopeMod
  })
  // 4) 两个业务模块：共享上面同一个 scopeMod
  const handlersMod = load('src/main/workspace/handlers.ts', {
    electron: electronMock,
    'fs/promises': fsPromises,
    path,
    '../../shared/types': sharedTypesMock,
    '../sandbox/policy': policyMock,
    '../sandbox/authorize': authorizeMod,
    '../sandbox/scopeCheck': scopeCheckMod,
    '../tools/common': commonMock,
    '../../shared/codeLanguage': { languageForPath: () => 'text' },
    './scope': scopeMod
  })
  const fileOpsMod = load('src/main/tools/fileOps.ts', {
    fs: { existsSync: () => false },
    'fs/promises': fsPromises,
    electron: electronMock,
    path,
    '../../shared/types': sharedTypesMock,
    '../sandbox/authorize': authorizeMod,
    '../sandbox/scopeCheck': scopeCheckMod,
    '../tracking/fileChanges': { trackFileChange: () => {}, MAX_TRACKED_FILE_CHARS: 0 },
    '../../shared/ipcChannels': {},
    './common': commonMock,
    './approval': { preApprovalOf: () => null },
    '../workspace/scope': scopeMod
  })

  const event = { sender: {} }
  await handlersMod.handleSetProject(event, 'D:\\project-A')
  await fileOpsMod.handleReadFile(event, 'src\\config.ts', 101)
  // Actual selectConversation synchronizes project B through the same set-project IPC.
  await handlersMod.handleSetProject(event, 'D:\\project-B')
  const result = await fileOpsMod.handleReadFile(event, 'src\\config.ts', 101)
  console.log('conversation 101 reads:', reads, 'success:', result.success)
  assert.equal(reads[1], reads[0], 'Conversation A must retain project A after switching the UI to project B')
  await handlersMod.handleSetSessionWorkspace(event, 202)
  await fileOpsMod.handleReadFile(event, 'src\\config.ts', 202)
  assert.equal(reads[2], 'D:\\project-B\\src\\config.ts')
  await fileOpsMod.handleReadFile(event, 'src\\config.ts', 101)
  assert.equal(reads[3], reads[0])
  const unscoped = await fileOpsMod.handleReadFile(event, 'src\\config.ts')
  assert.equal(unscoped.success, false)
  await handlersMod.handleSetSessionWorkspace(event, 303, null)
  await fileOpsMod.handleReadFile(event, 'src\\config.ts', 303)
  assert.match(reads[4], /work-mode-projects[\\/]303[\\/]/)
  await handlersMod.handleSetSessionWorkspace(event, 101, null)
  await fileOpsMod.handleReadFile(event, 'src\\config.ts', 101)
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
    '@/services/api': api,
    // 右栏 diff 的开关：本例只看「换账号后迟到的列表响应不得回填」，右栏动作给空壳。
    '@/stores/previewStore': { usePreviewStore: { getState: () => ({ openDiff() {}, closeDiff() {} }) } },
    '@/stores/runStore': {
      getRun: () => undefined,
      patchRun: () => {},
      resetRun: () => {},
      settleCompletedRun: () => {},
      takePendingRunDuration: () => null
    },
    '@/stores/composerStore': { useComposerStore: { getState: () => ({ keepComposerDraft() {} }) } },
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
