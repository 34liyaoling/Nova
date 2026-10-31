'use strict'
/**
 * 租户路径规则单测：路径拼装 + 租户校验（纯函数，不依赖 Electron）。
 *
 * 覆盖三件事：
 *  1. 同一账号 + 同一设备才得到同一份配置路径；
 *  2. 二维缺一（未登录 / 无设备）都不能被当成合法租户；
 *  3. 旧整机配置路径保持可读，供迁移复制。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const rules = load('src/main/paths/novaPathRules.ts', { 'node:path': path })

const A = { userId: 1, deviceId: '11111111-1111-1111-1111-111111111111' }
const B = { userId: 2, deviceId: '22222222-2222-2222-2222-222222222222' }

test('配置路径按 userId + deviceId 分区', () => {
  const base = path.resolve('/tmp/nova')
  const aDir = rules.tenantConfigDir(base, A)
  const bDir = rules.tenantConfigDir(base, B)
  assert.notEqual(aDir, bDir)
  assert.equal(aDir, path.join(base, 'config', '1', A.deviceId))
  assert.equal(rules.tenantConfigFile(base, A), path.join(aDir, 'plugin-config.json'))
})

test('缺任一租户维度即非法', () => {
  assert.equal(rules.isValidTenant(null), false)
  assert.equal(rules.isValidTenant({}), false)
  assert.equal(rules.isValidTenant({ userId: 1 }), false)
  assert.equal(rules.isValidTenant({ userId: 1, deviceId: 'not-a-uuid' }), false)
  assert.equal(rules.isValidTenant({ userId: 0, deviceId: A.deviceId }), false)
  assert.equal(rules.isValidTenant(A), true)
})

test('旧整机配置路径可单独定位（迁移时只读复制）', () => {
  const base = path.resolve('/tmp/nova')
  assert.equal(rules.legacyMcpConfigFile(base), path.join(base, 'mcp.json'))
  assert.equal(rules.tenantKey(A), `1/${A.deviceId}`)
})
