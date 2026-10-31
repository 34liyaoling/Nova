'use strict'
/**
 * 版本比较：数字段逐段、缺失补 0、预发布小于正式版、不可解析回退字典序。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const v = load('src/shared/version.ts', {})

test('常规版本逐段比较', () => {
  assert.equal(v.compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(v.compareVersions('1.0.0', '1.0.1'), -1)
  assert.equal(v.compareVersions('1.2.0', '1.1.9'), 1)
  assert.equal(v.compareVersions('2.0', '2.0.1'), -1)
  assert.equal(v.compareVersions('2025.7.1', '2025.7.10'), -1)
  assert.equal(v.compareVersions('v1.2.3', '1.2.3'), 0)
})

test('缺失段补 0：2026.10 与 2026.10.0 等价', () => {
  assert.equal(v.compareVersions('2026.10', '2026.10.0'), 0)
  assert.equal(v.compareVersions('2026.10', '2026.11'), -1)
})

test('预发布版本小于正式版', () => {
  assert.equal(v.compareVersions('1.0.0-beta', '1.0.0'), -1)
  assert.equal(v.compareVersions('1.0.0', '1.0.0-beta'), 1)
  assert.equal(v.compareVersions('1.0.0-alpha', '1.0.0-beta'), -1)
})

test('不可解析时回退字典序且不抛错', () => {
  assert.equal(v.compareVersions('nightly', 'nightly'), 0)
  assert.equal(v.compareVersions('alpha', 'beta'), -1)
  assert.equal(v.compareVersions('1.0.0', 'nightly') >= -1, true)
})

test('isUpdateAvailable 只在目录版本更新时返回 true', () => {
  assert.equal(v.isUpdateAvailable('1.0.0', '1.0.1'), true)
  assert.equal(v.isUpdateAvailable('1.0.1', '1.0.0'), false)
  assert.equal(v.isUpdateAvailable('1.0.0', '1.0.0'), false)
  assert.equal(v.isUpdateAvailable('2025.7.1', '2025.7.1'), false)
})
