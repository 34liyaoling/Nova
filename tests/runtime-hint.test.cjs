'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const { detectRuntimeHint, findRuntimeInCommand } = load('src/main/runtimes/commandHint.ts', {})

const CMD_NOT_FOUND_ZH =
  "'python' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。"
const CMD_NOT_FOUND_EN =
  "'python' is not recognized as an internal or external command,\r\noperable program or batch file."
const BASH_NOT_FOUND = 'bash: line 1: node: command not found'
const PS_NOT_FOUND =
  "无法将“java”项识别为 cmdlet、函数、脚本文件或可运行程序的名称。"

test('缺运行时：cmd 中文/英文、bash、PowerShell 四种方言都能识别', () => {
  for (const stderr of [CMD_NOT_FOUND_ZH, CMD_NOT_FOUND_EN, BASH_NOT_FOUND, PS_NOT_FOUND]) {
    const cmd = stderr === BASH_NOT_FOUND ? 'node -v' : 'python -c 1'
    const r = detectRuntimeHint(cmd, 9009, stderr)
    assert.ok(r, '应识别为缺运行时: ' + stderr)
    assert.ok(r.hint.length > 20, '提示要有实际内容')
    assert.ok(['python', 'node', 'java', 'git'].includes(r.runtime), '运行时归类要有效')
  }
})

test('缺运行时：按运行时给出对应建议', () => {
  assert.equal(detectRuntimeHint('python a.py', 9009, CMD_NOT_FOUND_ZH).runtime, 'python')
  assert.equal(detectRuntimeHint('npm install', 1, BASH_NOT_FOUND).runtime, 'node')
  assert.equal(
    detectRuntimeHint('java -jar app.jar', 1, PS_NOT_FOUND).runtime,
    'java'
  )
})

test('缺运行时：链式命令也能定位到真正的运行时', () => {
  // 首个 token 是 cd，不能因此漏判
  assert.equal(findRuntimeInCommand('cd sub && python run.py'), 'python')
  assert.equal(findRuntimeInCommand('mkdir -p out; npx tsc'), 'node')
})

test('不误伤：成功退出时即使 stderr 有噪音也不提示', () => {
  assert.equal(detectRuntimeHint('python a.py', 0, CMD_NOT_FOUND_ZH), null)
})

test('不误伤：Python 自身的业务异常不能说成"没装 Python"', () => {
  const stderr = "ModuleNotFoundError: No module named 'pandas'"
  assert.equal(detectRuntimeHint('python a.py', 1, stderr), null)
  const syntaxErr = 'Traceback (most recent call last):\n  File "a.py", line 1\nSyntaxError'
  assert.equal(detectRuntimeHint('python a.py', 1, syntaxErr), null)
})

test('不误伤：超时/取消（exitCode=null）不提示', () => {
  assert.equal(detectRuntimeHint('python a.py', null, '[Process terminated: timeout]'), null)
})

test('不误伤：普通命令失败但没有运行时关键字时不提示', () => {
  assert.equal(detectRuntimeHint('ls nope', 1, 'ls: cannot access nope'), null)
})
