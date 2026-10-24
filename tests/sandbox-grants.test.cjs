'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

/**
 * 越界授权的存储语义。
 *
 * <p>这些断言锁的是「一次放行到底放开了多大范围」——v4 之前的键是工作目录，
 * 导致允许过一次越界命令就等于该工作目录的越界全免；现在键是目标所在目录。
 * 这是安全边界，不能只靠人工点一遍确认。</p>
 */

function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nova-grants-'))
}

const SHARED_TYPES_STUB = { isSafeCommandVerb: () => true, RULE_IMMUNE_TOOLS: [] }

function loadPolicy(userDataDir) {
  return load(
    'src/main/sandbox/policy.ts',
    {
      electron: { app: { getPath: () => userDataDir } },
      fs,
      path,
      '../../shared/types': SHARED_TYPES_STUB
    },
    {}
  )
}

test('授权按目录去重：同一目录两次授权合并成一行，类型取并集', () => {
  const policy = loadPolicy(tempUserData())
  const dir = path.join(os.tmpdir(), 'nova-grant-a')

  policy.addGrant(dir, ['read'])
  policy.addGrant(dir, ['write'])

  const grants = policy.listGrants()
  assert.equal(grants.length, 1, '同一目录不该出现两行')
  assert.deepEqual([...grants[0].kinds].sort(), ['read', 'write'], '已授予的类型要并集而非覆盖')
})

test('不同目录各自一行，不会被合并', () => {
  const policy = loadPolicy(tempUserData())
  const a = path.join(os.tmpdir(), 'nova-grant-a')
  const b = path.join(os.tmpdir(), 'nova-grant-b')

  policy.addGrant(a, ['read'])
  policy.addGrant(b, ['command'])

  const grants = policy.listGrants()
  assert.equal(grants.length, 2)
  assert.deepEqual(grants.map((g) => g.root).sort(), [a, b].sort())
})

test('判定按类型隔离：允许过读取不等于允许写入', () => {
  const policy = loadPolicy(tempUserData())
  const dir = path.join(os.tmpdir(), 'nova-grant-kinds')

  policy.addGrant(dir, ['read'])

  assert.equal(policy.hasGrant(dir, 'read'), true)
  assert.equal(policy.hasGrant(dir, 'write'), false, '读授权不能顺带放开写')
  assert.equal(policy.hasGrant(dir, 'command'), false, '读授权不能顺带放开命令')
})

test('Windows 下同一路径的大小写差异算同一行', { skip: process.platform !== 'win32' }, () => {
  const policy = loadPolicy(tempUserData())
  policy.addGrant('C:\\NovaGrantTest\\Logs', ['read'])
  policy.addGrant('c:\\novagranttest\\logs', ['write'])

  assert.equal(policy.listGrants().length, 1, 'NTFS 大小写不敏感，不该记成两行')
})

test('v3 文件里的 grants 不继承：旧键是工作目录，语义不同', () => {
  const dir = tempUserData()
  fs.writeFileSync(
    path.join(dir, 'sandbox-policy.json'),
    JSON.stringify({
      version: 3,
      fileAccess: 'write',
      approvalPolicy: 'danger-only',
      confirmTimeoutSec: 120,
      grants: [{ root: 'C:\\work', kinds: ['command'], grantedAt: '2026-10-24T13:14:49.178Z' }],
      rules: []
    })
  )

  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  assert.equal(policy.listGrants().length, 0, '旧的整树放行授权必须丢弃，不能被读成某个目录的授权')
  const rewritten = JSON.parse(fs.readFileSync(path.join(dir, 'sandbox-policy.json'), 'utf8'))
  assert.equal(rewritten.version, 4, '迁移后要落盘成新版本')
})

test('v4 文件里的 grants 正常保留', () => {
  const dir = tempUserData()
  fs.writeFileSync(
    path.join(dir, 'sandbox-policy.json'),
    JSON.stringify({
      version: 4,
      fileAccess: 'write',
      approvalPolicy: 'danger-only',
      confirmTimeoutSec: 120,
      grants: [{ root: 'C:\\logs', kinds: ['read'], grantedAt: '2026-10-24T13:14:49.178Z' }],
      rules: []
    })
  )

  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  const grants = policy.listGrants()
  assert.equal(grants.length, 1)
  assert.deepEqual(grants[0].kinds, ['read'])
})

test('撤销：单类型撤到空则该行消失，全部撤销一次清空', () => {
  const policy = loadPolicy(tempUserData())
  const dir = path.join(os.tmpdir(), 'nova-grant-revoke')

  policy.addGrant(dir, ['read', 'write'])
  policy.revokeGrant(dir, ['read'])
  assert.deepEqual(policy.listGrants()[0].kinds, ['write'], '只撤掉指定类型')

  policy.revokeGrant(dir, ['write'])
  assert.equal(policy.listGrants().length, 0, '类型撤空后该行不该以空数组形式留着')

  policy.addGrant(dir, ['read'])
  policy.revokeAllGrants()
  assert.equal(policy.listGrants().length, 0)
})

test('切换到只读会清空越界授权', () => {
  const policy = loadPolicy(tempUserData())
  policy.addGrant(path.join(os.tmpdir(), 'nova-grant-ro'), ['write'])
  assert.equal(policy.listGrants().length, 1)

  policy.setMode({ fileAccess: 'readonly' })
  assert.equal(policy.listGrants().length, 0, '只读档下不存在可授权的空间')
})
