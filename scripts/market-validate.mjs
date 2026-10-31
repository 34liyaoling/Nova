#!/usr/bin/env node
/**
 * `market:validate` —— 校验 `.nova-plugin/plugin.json` 包规范与索引条目。
 *
 * 用法：
 *   node scripts/market-validate.mjs <包目录 | plugin.json | index.json> [...]
 *
 * 退出码：全部通过 0；任一包/条目有问题 1（并逐条打印 `文件 → 字段: 原因`）。
 * 只做校验，不改任何文件；用于本地与 nova-plugins 仓库 CI（Q3）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ts = require('typescript')

function loadSpec() {
  const file = path.resolve('src/main/plugins/packageSpec.ts')
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', compiled)((name) => {
    if (name === 'node:path') return path
    throw new Error(`Unexpected dependency: ${name}`)
  }, mod, mod.exports)
  return mod.exports
}

const spec = loadSpec()

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    return { __error: e instanceof Error ? e.message : String(e) }
  }
}

function packageRootOf(manifestPath) {
  // <root>/.nova-plugin/plugin.json → <root>
  return path.dirname(path.dirname(manifestPath))
}

/** 清单里的文件引用必须真实存在（技能入口 / MCP 配置 / 图标与截图）。 */
function checkReferencedFiles(pkgRoot, manifest, issues) {
  for (const [i, skill] of (manifest.skills ?? []).entries()) {
    if (!spec.isSafePackagePath(skill?.path)) continue
    const file = path.join(pkgRoot, skill.path, 'SKILL.md')
    if (!fs.existsSync(file)) {
      issues.push({ field: `skills[${i}].path`, message: `缺少 ${skill.path}/SKILL.md` })
    }
  }
  if (Array.isArray(manifest.mcp) && manifest.mcp.length > 0) {
    const rootMcp = path.join(pkgRoot, 'mcp.json')
    for (const [i, ref] of manifest.mcp.entries()) {
      if (ref?.path && spec.isSafePackagePath(ref.path)) {
        if (!fs.existsSync(path.join(pkgRoot, ref.path))) {
          issues.push({ field: `mcp[${i}].path`, message: `MCP 配置不存在：${ref.path}` })
        }
      } else if (!fs.existsSync(rootMcp)) {
        issues.push({ field: `mcp[${i}].path`, message: '未提供包根 mcp.json，也未声明 path' })
      }
    }
  }
  const ui = manifest.interface
  if (ui?.icon !== undefined && spec.isSafePackagePath(ui.icon) && !fs.existsSync(path.join(pkgRoot, ui.icon))) {
    issues.push({ field: 'interface.icon', message: `图标不存在：${ui.icon}` })
  }
  for (const [i, shot] of (ui?.screenshots ?? []).entries()) {
    if (spec.isSafePackagePath(shot) && !fs.existsSync(path.join(pkgRoot, shot))) {
      issues.push({ field: `interface.screenshots[${i}]`, message: `截图不存在：${shot}` })
    }
  }
}

function collectTargets(arg) {
  if (!fs.existsSync(arg)) {
    console.error(`✗ 路径不存在：${arg}`)
    process.exitCode = 1
    return []
  }
  const stat = fs.statSync(arg)
  if (stat.isDirectory()) {
    const manifestPath = path.join(arg, '.nova-plugin', 'plugin.json')
    if (!fs.existsSync(manifestPath)) {
      console.error(`✗ ${arg} → 缺少 .nova-plugin/plugin.json`)
      process.exitCode = 1
      return []
    }
    return [{ label: manifestPath, manifestPath }]
  }
  return [{ label: arg, manifestPath: arg }]
}

function main() {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error('用法：node scripts/market-validate.mjs <包目录 | plugin.json | index.json> [...]')
    process.exit(2)
  }

  let failed = false
  const failures = []

  for (const arg of args) {
    for (const target of collectTargets(arg)) {
      const raw = readJson(target.manifestPath)
      if (raw && raw.__error) {
        failures.push(`${target.label} → (json): 无法解析（${raw.__error}）`)
        failed = true
        continue
      }

      // index.json：{ packages: [ manifest... ] } 或单个包清单。
      if (raw && Array.isArray(raw.packages)) {
        const entries = raw.packages.map((manifest, i) => ({
          file: `${target.label}#packages[${i}]`,
          manifest
        }))
        for (const result of spec.validatePackageSet(entries)) {
          if (result.issues.length === 0) {
            console.log(`✔ ${result.file}`)
            continue
          }
          failed = true
          for (const issue of result.issues) {
            const line = `${result.file} → ${issue.field}: ${issue.message}`
            failures.push(line)
          }
        }
        continue
      }

      const pkgRoot = packageRootOf(target.manifestPath)
      const issues = spec.validatePackageManifest(raw).issues.slice()
      if (target.manifestPath.endsWith('plugin.json')) checkReferencedFiles(pkgRoot, raw, issues)
      if (issues.length === 0) {
        console.log(`✔ ${target.label}`)
        continue
      }
      failed = true
      for (const issue of issues) failures.push(`${target.label} → ${issue.field}: ${issue.message}`)
    }
  }

  if (failed) {
    for (const line of failures) console.error(`✗ ${line}`)
    console.error(`\n共 ${failures.length} 个问题。`)
    process.exit(1)
  }
  console.log('\n全部通过。')
}

main()
