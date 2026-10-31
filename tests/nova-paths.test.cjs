'use strict'
/**
 * `~/.nova` 目录底座路径规则单测（纯函数，不依赖 Electron）。
 *
 * 覆盖：
 *  1. 设备级 vs 账号级路径各就各位，且不同账号 / 不同设备互不重叠；
 *  2. 非法 userId 直接抛错（fail-closed，不拼出 NaN 目录）；
 *  3. 旧布局路径可单独定位，供迁移期只读兼容。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const rules = load('src/main/paths/novaPathRules.ts', { 'node:path': path })

const base = path.resolve('/tmp/nova')
const A = { userId: 1, deviceId: '11111111-1111-1111-1111-111111111111' }
const B = { userId: 2, deviceId: '22222222-2222-2222-2222-222222222222' }

test('设备级路径与账号无关', () => {
  assert.equal(rules.deviceIdFile(base), path.join(base, 'state', 'device-id'))
  assert.equal(rules.cacheDir(base), path.join(base, 'cache'))
  assert.equal(rules.marketCacheDir(base), path.join(base, 'cache', 'market'))
  assert.equal(rules.logsDir(base), path.join(base, 'logs'))
})

test('账号级路径按 userId + deviceId 分区', () => {
  assert.equal(rules.pluginsDir(base, A), path.join(base, 'plugins', '1', A.deviceId))
  assert.equal(rules.pluginDataDir(base, A), path.join(base, 'plugin-data', '1', A.deviceId))
  assert.equal(rules.mcpStateDir(base, A), path.join(base, 'mcps', '1', A.deviceId))
  assert.equal(rules.tenantConfigFile(base, A), path.join(base, 'config', '1', A.deviceId, 'plugin-config.json'))
  assert.equal(rules.memoryDir(base, 1), path.join(base, 'memory', '1'))
  assert.equal(rules.stateFile(base, 1), path.join(base, 'state', '1.json'))

  assert.notEqual(rules.pluginsDir(base, A), rules.pluginsDir(base, B))
  // 同账号换设备必须换目录（防 %APPDATA% 漫游把插件带到另一台机器）。
  const sameUserOtherDevice = { userId: 1, deviceId: B.deviceId }
  assert.notEqual(rules.pluginsDir(base, A), rules.pluginsDir(base, sameUserOtherDevice))
})

test('非法 userId 抛错而不是拼出错误路径', () => {
  assert.throws(() => rules.memoryDir(base, 0), /用户标识非法/)
  assert.throws(() => rules.stateFile(base, NaN), /用户标识非法/)
  assert.throws(() => rules.stateFile(base, 1.5), /用户标识非法/)
  assert.throws(() => rules.memoryDir(base, -3), /用户标识非法/)
})

test('租户路径拒绝越界注入：deviceId 必须是 UUID，userId 必须是正整数', () => {
  assert.throws(
    () => rules.pluginsDir(base, { userId: 1, deviceId: '../evil' }),
    /租户上下文非法/
  )
  assert.throws(
    () => rules.pluginDataDir(base, { userId: 1, deviceId: path.resolve('/tmp/abs') }),
    /租户上下文非法/
  )
  assert.throws(
    () => rules.mcpStateDir(base, { userId: NaN, deviceId: A.deviceId }),
    /租户上下文非法/
  )
  assert.throws(
    () => rules.legacyPluginsDir(base, { userId: 1, deviceId: '' }),
    /租户上下文非法/
  )
})

test('旧布局路径可单独定位（迁移期只读兼容）', () => {
  assert.equal(
    rules.legacyPluginsDir(base, A),
    path.join(base, 'market', '1', A.deviceId)
  )
  assert.equal(rules.legacyMarketCacheDir(base), path.join(base, 'market-cache'))
  assert.equal(rules.legacyDeviceIdFile(base), path.join(base, 'device-id'))
  assert.equal(
    rules.legacyTenantConfigFile(base, A),
    path.join(base, 'config', '1', A.deviceId, 'plugin-config.json')
  )
})
