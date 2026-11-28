'use strict'
/**
 * diff 面板的「复制 / 滚动 / 配色」不变量。
 *
 * 这几项是纯 DOM/CSS 行为，Node 里没有布局引擎，无法直接断言像素结果；
 * 这里做两件事：
 *  1. 对组件源码做结构断言，防止把这些约束改回去（去 NBSP、行号槽不可选、
 *     切文件归零、行号不再半透明）；
 *  2. 用 WCAG 公式复算实际配色，断言达到 4.5:1（10px 小字号）。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
/**
 * 源码文本断言：先把换行统一成 LF 再比。
 *
 * 这批用例断言的是「源码里有没有这段结构」，`/\n\s*重命名\n/` 这类写法在
 * `core.autocrlf=true` 的 Windows 检出上会因行尾是 `\r\n` 而失败 —— 仓库里的内容
 * 本是 LF，失败纯属检出配置差异，与代码无关。归一化后同一份断言在各平台口径一致。
 */
const source = fs
  .readFileSync(path.join(root, 'src/renderer/src/components/chat/FileDiffView.tsx'), 'utf8')
  .replace(/\r\n/g, '\n')

test('复制不会带行号/占位符：行号槽不可选，空行不再用 NBSP', () => {
  assert.ok(
    !/\\u00A0/.test(source),
    '空行不能再塞 U+00A0，否则复制出来的代码含有不可见字符'
  )
  assert.match(
    source,
    /className="sticky left-0 z-10 flex shrink-0 select-none bg-card"/,
    '行号 + 标记整槽必须 select-none，否则拖选代码会把行号带进剪贴板'
  )
  assert.match(
    source,
    /sticky left-0 z-10 flex select-none items-center/,
    '折叠提示整块必须不可选，复制时不能出现「⋯ 省略 N 行」'
  )
})

test('切文件时滚动位置归零', () => {
  const block = /useEffect\(\(\) => \{[\s\S]*?\}, \[selected\?\.absPath\]\)/.exec(source)
  assert.ok(block, '必须存在以 selected.absPath 为依赖的 effect')
  assert.match(block[0], /scrollTop = 0/, '纵向滚动要归零')
  assert.match(block[0], /scrollLeft = 0/, '横向滚动要归零，否则长行残留偏移')
})

test('行号与增删标记达到 WCAG 4.5:1（10px 小字号）', () => {
  const lin = (channel) => {
    const c = channel / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  const ratio = (fg, bg) => {
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x)
    return (a + 0.05) / (b + 0.05)
  }

  const WHITE = [255, 255, 255]
  const DARK_CARD = [28, 28, 32]
  const MUTED_LIGHT = [107, 114, 128]
  const MUTED_DARK = [161, 161, 170]

  assert.ok(ratio(MUTED_LIGHT, WHITE) >= 4.5, '浅色行号必须 ≥4.5:1')
  assert.ok(ratio(MUTED_DARK, DARK_CARD) >= 4.5, '深色行号必须 ≥4.5:1')

  // 50% 透明度（旧实现）在两种主题下都不合格 —— 这就是必须去掉 /50 的量化依据
  const blend = (fg, bg) => fg.map((c, i) => Math.round(c * 0.5 + bg[i] * 0.5))
  assert.ok(ratio(blend(MUTED_LIGHT, WHITE), WHITE) < 4.5, '旧的 50% 行号在浅色下不合格')
  assert.ok(ratio(blend(MUTED_DARK, DARK_CARD), DARK_CARD) < 4.5, '旧的 50% 行号在深色下不合格')

  assert.ok(ratio([4, 120, 87], WHITE) >= 4.5, 'emerald-700 的 + 号 ≥4.5:1')
  assert.ok(ratio([220, 38, 38], WHITE) >= 4.5, 'red-600 的 - 号 ≥4.5:1')
  assert.ok(ratio([52, 211, 153], DARK_CARD) >= 4.5, 'emerald-400 深色 ≥4.5:1')
  assert.ok(ratio([248, 113, 113], DARK_CARD) >= 4.5, 'red-400 深色 ≥4.5:1')

  assert.match(source, /text-emerald-700 dark:text-emerald-400/, '浅色用 emerald-700')
  assert.match(source, /text-red-600 dark:text-red-400/, '浅色用 red-600')
  assert.ok(!/text-muted-foreground\/50/.test(source), '行号不能再降到 50% 不透明度')
})

test('0 行的空文件有明确说明，不是空白面板', () => {
  assert.match(source, /display\.length === 0/, '必须显式处理 0 行')
  assert.match(source, /空文件（0 行）：本轮新建，没有内容/)
  assert.match(source, /空文件（0 行）：本轮删除，没有内容/)
})

test('无正文文案按真实原因区分（二进制/超大/预算）', () => {
  assert.match(source, /case 'binary':[\s\S]*?二进制文件，不做逐行预览/)
  assert.match(source, /case 'too-large':[\s\S]*?文件超过 2 MB，不做逐行预览/)
  assert.match(source, /case 'budget':[\s\S]*?预览内容预算已用尽/)
  assert.ok(
    !/改动由命令行或 MCP 工具产生/.test(source),
    '不能再把预算/二进制/超大文件都归因给命令行或 MCP'
  )
})

test('重命名有独立标识，且优先于「新增」', () => {
  assert.match(source, /file\.renamedFrom \? \(/, '必须读取主进程给的 renamedFrom')
  assert.match(source, /title=\{`由 \$\{file\.renamedFrom\} 重命名`\}/, '悬停要能看到从哪个路径改名而来')
  assert.match(source, /\n\s*重命名\n/, '徽标文案必须是「重命名」')
  // renamedFrom 分支必须排在 created/deleted 之前：纯改名的新路径在 HEAD 里不存在，
  // 若让 kind 先命中，会被误标成「新增」并显示 +N（整份标绿）。
  const renameIdx = source.indexOf('file.renamedFrom ? (')
  const createdIdx = source.indexOf("kind === 'created' ? (")
  assert.ok(renameIdx >= 0 && createdIdx > renameIdx, '重命名徽标必须优先于新增/删除')
})

test('纯改名的正文标明「内容未改动」，不再只剩一段折叠行', () => {
  assert.match(source, /selected\.renamedFrom \? \(/, '正文要显示改名来源')
  assert.match(source, /numbered\.every\(\(r\) => r\.row\.type === 'same'\)/, '只有全部未变时才判定为纯改名')
  assert.match(source, /（内容未改动）/, '纯改名要有明确文案')
})
