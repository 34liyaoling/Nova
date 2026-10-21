'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const { originOf, isPermissionAllowed } = load('src/main/permissionPolicy.ts', {
  // 只用到 type Session，运行时不 require electron；给个空壳避免 loader 报缺模块
  electron: {}
})

test('originOf 能正确处理自定义协议（URL.origin 对 nova:// 会返回 "null"）', () => {
  assert.equal(originOf('nova://renderer/index.html'), 'nova://renderer')
  assert.equal(originOf('nova://renderer'), 'nova://renderer')
  assert.equal(originOf('http://localhost:5173/index.html'), 'http://localhost:5173')
  assert.equal(originOf('https://EXAMPLE.com/a/b?c=1'), 'https://example.com')
  // 非法输入不抛，返回空串 → 调用方按「不可信」处理
  assert.equal(originOf(''), '')
  assert.equal(originOf('not a url'), '')
})

test('白名单外的权限一律拒绝（摄像头/麦克风/通知/地理位置等）', () => {
  const origin = 'nova://renderer'
  for (const permission of [
    'media',
    'mediaKeySystem',
    'geolocation',
    'notifications',
    'midi',
    'serial',
    'hid',
    'usb',
    'display-capture',
    'clipboard-read',
    'openExternal'
  ]) {
    assert.equal(
      isPermissionAllowed(permission, 'nova://renderer/index.html', origin),
      false,
      `${permission} 必须拒绝`
    )
  }
})

test('复制按钮依赖的剪贴板写入放行', () => {
  assert.equal(
    isPermissionAllowed('clipboard-sanitized-write', 'nova://renderer/index.html', 'nova://renderer'),
    true
  )
  // dev 下来源是 dev server
  assert.equal(
    isPermissionAllowed('clipboard-sanitized-write', 'http://localhost:5173/', 'http://localhost:5173'),
    true
  )
})

test('即使权限在白名单里，非自身来源也拒绝', () => {
  assert.equal(
    isPermissionAllowed('clipboard-sanitized-write', 'https://evil.example/x', 'nova://renderer'),
    false
  )
  assert.equal(isPermissionAllowed('clipboard-sanitized-write', '', 'nova://renderer'), false)
})
