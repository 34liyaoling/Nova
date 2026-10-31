'use strict'
/**
 * 外部链接策略（P6）：只放行 https + 白名单域名。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const policy = load('src/main/security/externalUrl.ts', { 'node:url': require('node:url') })

test('白名单内的 https 链接放行', () => {
  assert.equal(policy.isAllowedExternalUrl('https://github.com/anthropics/skills'), true)
  assert.equal(policy.isAllowedExternalUrl('https://codeload.github.com/x/y.zip'), true)
  assert.equal(policy.isAllowedExternalUrl('https://docs.anthropic.com/en/docs'), true)
  assert.equal(policy.isAllowedExternalUrl('https://thenova.fun'), true)
  assert.equal(policy.isAllowedExternalUrl(' https://github.com/a '), true)
})

test('非 https、非白名单、非法 URL 一律拒绝', () => {
  assert.equal(policy.isAllowedExternalUrl('http://github.com/a'), false)
  assert.equal(policy.isAllowedExternalUrl('javascript:alert(1)'), false)
  assert.equal(policy.isAllowedExternalUrl('file:///C:/x'), false)
  assert.equal(policy.isAllowedExternalUrl('https://evil.example.com/a'), false)
  assert.equal(policy.isAllowedExternalUrl('not a url'), false)
  assert.equal(policy.isAllowedExternalUrl(null), false)
  assert.equal(policy.isAllowedExternalUrl(42), false)
})

test('清单声明的 archiveHosts 可作为额外白名单（仍需 https）', () => {
  assert.equal(policy.isAllowedExternalUrl('https://cdn.example.com/a', ['cdn.example.com']), true)
  assert.equal(policy.isAllowedExternalUrl('http://cdn.example.com/a', ['cdn.example.com']), false)
})

test('归档白名单与外部白名单共用同一来源', () => {
  assert.equal(policy.isAllowedArchiveHost('codeload.github.com'), true)
  assert.equal(policy.isAllowedArchiveHost('cdn.example.com', ['cdn.example.com']), true)
  assert.equal(policy.isAllowedArchiveHost('evil.example.com'), false)
})
