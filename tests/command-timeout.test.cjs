'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

/**
 * run_command 的同步等待语义。
 *
 * <p>默认 120s：到点**不再杀进程**，而是转后台继续跑；连续 20s 无新输出会提前触发同一次转换。
 * 后端 `run_command` 走长窗口（620s），所以这里不需要再留「比后端短」的余量。
 * 同时锁住 get_task_output 的 waitMs 边界（默认 60s、最长 600s，越界钳制不报错）。</p>
 *
 * fileHandlers 依赖面很大，本用例只调用纯函数，因此所有依赖都按空实现注入。
 */
const { clampCommandTimeout, clampTaskWait } = load('src/main/ipc/fileHandlers.ts', {
  'fs/promises': {},
  fs: {},
  electron: {},
  path: require('node:path'),
  os: require('node:os'),
  crypto: require('node:crypto'),
  './fileTurnSnapshots': {},
  './fileChangeUtils': {},
  '../../shared/lineDiff': {},
  '../../shared/codeLanguage': {},
  '../runtimes/env': {},
  '../runtimes/commandHint': {},
  '../runtimes/install': {},
  '../runtimes/layout': {},
  '../runtimes/prefs': {},
  '../runtimes/envBlock': {},
  '../runtimes/probe': {},
  child_process: {},
  '../../shared/types': {},
  '../sandbox/policy': {},
  '../sandbox/confirm': {},
  // 审批统一化：本用例只测超时纯函数，画像与登记表按空实现注入即可。
  '../sandbox/fileRules': { matchFileRule: () => null },
  '../sandbox/actionProfile': {},
  '../sandbox/approvalRegistry': {}
})

test('未传超时 → 默认 120000（到时转后台，不杀进程）', () => {
  assert.equal(clampCommandTimeout(), 120_000)
})

test('显式传 300000 → 按 300000 执行', () => {
  assert.equal(clampCommandTimeout(300_000), 300_000)
})

test('低于下限 100 → 钳到 1000', () => {
  assert.equal(clampCommandTimeout(100), 1_000)
})

test('高于上限 999999999 → 钳到 600000', () => {
  assert.equal(clampCommandTimeout(999_999_999), 600_000)
})

test('get_task_output 未传 waitMs → 默认 60000', () => {
  assert.equal(clampTaskWait(), 60_000)
})

test('get_task_output waitMs 越界：超大钳到 600000、0 与负数回退默认、NaN 回退默认', () => {
  assert.equal(clampTaskWait(999_999), 600_000)
  assert.equal(clampTaskWait(600_001), 600_000)
  assert.equal(clampTaskWait(0), 60_000)
  assert.equal(clampTaskWait(-5), 60_000)
  assert.equal(clampTaskWait(Number.NaN), 60_000)
  assert.equal(clampTaskWait(500), 1_000)
  assert.equal(clampTaskWait(120_000), 120_000)
})
