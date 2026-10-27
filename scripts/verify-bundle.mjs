#!/usr/bin/env node
/**
 * 打包产物自检：拦住「源码正确、产物错误」的编译级坑。
 *
 * <h3>为什么需要</h3>
 * 1.0.7 因为下面这个坑整条发送链路挂掉，而 dev 与 tsc 全绿：
 * 源码里写 `await import('@/stores/chatStore').then((m) => m.useChatStore.getState())`，
 * 生产构建时 Vite 的预加载包装（__vitePreload）+ Rollup 的动态 import 内联会把这个
 * `.then` 的接收者错位成内联后的**窄对象**（`{ openDiff }`），运行时 `m.useChatStore`
 * 是 undefined —— 报 "Cannot read properties of undefined (reading 'getState')"。
 * 原生 ESM（dev）没有这层改写，所以本地永远复现不出来。
 *
 * <h3>判据</h3>
 * 正常情况下 `__vitePreload(...)` 的结果不会再接 `.then(...)`；一旦出现
 * `import.meta.url).then(`，就说明有动态 import 的 `.then` 被错位了。
 * 这是一条**只在产物里成立**的特征，误报风险极低（正常代码不会对 import.meta.url
 * 的结果链 .then）。
 *
 * 用法：`npm run build` 自动调用；发版脚本 release.mjs 也会在构建后调用。
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const assetsDir = join(root, 'out', 'renderer', 'assets')

/** 错位特征：预加载结果被当作模块命名空间继续 .then 链。 */
const MISALIGNED = /import\.meta\.url\)\.then\(/g

if (!existsSync(assetsDir)) {
  console.error(`[verify-bundle] 找不到渲染层产物目录：${assetsDir}`)
  process.exit(1)
}

const files = readdirSync(assetsDir).filter((f) => f.endsWith('.js'))
let problems = 0

for (const file of files) {
  const full = join(assetsDir, file)
  if (!statSync(full).isFile()) continue
  const src = readFileSync(full, 'utf-8')
  const hits = src.match(MISALIGNED)
  if (!hits) continue

  problems += hits.length
  console.error(
    `\n[verify-bundle] ✗ ${file} 里有 ${hits.length} 处动态 import 的 .then 被错位：\n` +
      '    典型成因：源码写了 `import(...).then((m) => m.useChatStore.getState())`。\n' +
      '    改法：拆成两行 —— `const { useChatStore } = await import(...)` 再 `useChatStore.getState()`。\n'
  )
}

if (problems > 0) {
  console.error(`[verify-bundle] 产物自检失败（${problems} 处），已阻止继续打包/发版。`)
  process.exit(1)
}

// ── 插件资产熔断：安装包里一个插件文件都不许出现 ──────────────────────────
// 插件（技能 / 专家 / MCP）必须由用户在插件市场按需下载，落在 userData 下；
// 一旦 build/extraResources 把它们带进产物，安装包会无谓变大且无法按用户隔离。
// 这里只拦「插件本体」特征，不拦 resources/vendor 里的 uv 运行时。
const FORBIDDEN_DIRS = new Set(['market', 'plugins', 'skills'])
const FORBIDDEN_FILES = new Set(['SKILL.md', 'AGENT.md'])

function scanPluginAssets(dir, base = dir) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const rel = full.slice(base.length + 1)
    if (entry.isDirectory()) {
      if (FORBIDDEN_DIRS.has(entry.name)) {
        problems += 1
        console.error(`[verify-bundle] ✗ 产物里出现了插件目录：${rel}`)
      } else {
        scanPluginAssets(full, base)
      }
      continue
    }
    if (entry.isFile() && FORBIDDEN_FILES.has(entry.name)) {
      problems += 1
      console.error(`[verify-bundle] ✗ 产物里出现了插件文件：${rel}`)
    }
  }
}

scanPluginAssets(join(root, 'out'))
scanPluginAssets(join(root, 'resources'))

if (problems > 0) {
  console.error(
    '[verify-bundle] 插件必须走市场按需下载，不能进安装包；已阻止打包。\n' +
      '    检查 package.json 的 build.files / build.extraResources 是否误带了 skills、plugins、market 目录。'
  )
  process.exit(1)
}

console.log(`[verify-bundle] ✓ 渲染层产物自检通过（${files.length} 个 js 文件）`)
console.log('[verify-bundle] ✓ 安装包内无插件资产（技能 / 专家 / MCP 均按需下载）')
