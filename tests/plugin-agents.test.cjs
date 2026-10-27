'use strict'
/**
 * 市场专家定义解析的回归测试。
 *
 * 覆盖：frontmatter 解析、无 frontmatter 容错、非法 code、空正文、工具白名单两种写法。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const { parseAgentMarkdown, toAgentDefinition, scanAgentsDir } = load('src/main/plugins/agents.ts', {
  fs: require('node:fs'),
  path: require('node:path'),
  'fs/promises': require('node:fs/promises')
})

test('解析 frontmatter 的 name / description / model / tools 与正文', () => {
  const md = [
    '---',
    'name: Code Reviewer',
    'description: 审查改动并给出可执行建议',
    'model: deepseek-v4',
    'tools: Read, Edit, run_command',
    '---',
    '',
    '你是一名代码审查专家。'
  ].join('\n')

  const parsed = parseAgentMarkdown(md)
  assert.equal(parsed.name, 'Code Reviewer')
  assert.equal(parsed.description, '审查改动并给出可执行建议')
  assert.equal(parsed.model, 'deepseek-v4')
  assert.deepEqual(parsed.tools, ['Read', 'Edit', 'run_command'])
  assert.equal(parsed.content, '你是一名代码审查专家。')
})

test('tools 支持 JSON 数组写法', () => {
  const md = ['---', 'name: A', 'tools: ["Read","mcp__git__*"]', '---', '正文'].join('\n')
  assert.deepEqual(parseAgentMarkdown(md).tools, ['Read', 'mcp__git__*'])
})

test('无 frontmatter 时整份文本作为正文', () => {
  const parsed = parseAgentMarkdown('直接就是正文\n第二行')
  assert.equal(parsed.content, '直接就是正文\n第二行')
  assert.equal(parsed.name, undefined)
})

test('非法 code 被拒绝', () => {
  assert.equal(toAgentDefinition('../evil', '正文'), null)
  assert.equal(toAgentDefinition('Has Space', '正文'), null)
})

test('空正文被拒绝，合法定义保留 name 兜底与占位模型过滤', () => {
  assert.equal(toAgentDefinition('empty', '---\nname: E\n---\n  '), null)

  const agent = toAgentDefinition('code-reviewer', '---\nname: 审查员\nmodel: deepseek\n---\n正文')
  assert.ok(agent)
  assert.equal(agent.code, 'code-reviewer')
  assert.equal(agent.name, '审查员')
  assert.equal(agent.model, undefined)
  assert.equal(agent.content, '正文')
})

test('扫描目录：新布局 .md 与旧布局 AGENT.md 都能识别，隐藏文件与坏包被跳过', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-agents-'))
  try {
    fs.writeFileSync(path.join(dir, 'market_code_reviewer.md'), '---\nname: 审查\n---\n正文 A')
    fs.mkdirSync(path.join(dir, 'market_debugger'))
    fs.writeFileSync(path.join(dir, 'market_debugger', 'AGENT.md'), '---\nname: 调试\n---\n正文 B')
    fs.writeFileSync(path.join(dir, '.installed.json'), '{"agent.x":"market_code_reviewer"}')
    fs.writeFileSync(path.join(dir, 'empty.md'), '---\nname: 空\n---\n')

    const agents = await scanAgentsDir(dir)
    assert.deepEqual(
      agents.map((a) => a.code).sort(),
      ['market_code_reviewer', 'market_debugger']
    )
    assert.equal(agents.find((a) => a.code === 'market_code_reviewer').content, '正文 A')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
