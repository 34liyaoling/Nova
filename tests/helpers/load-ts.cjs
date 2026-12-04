const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const root = path.resolve(__dirname, '../..')

/**
 * 用白名单依赖转译加载一个 .ts 文件。
 *
 * <p>白名单的意义：加载某个实现文件时，它引入的每个外部依赖都要被显式列出，
 * 于是「无意中多了一个依赖」会当场失败，而不是悄悄跑通。</p>
 *
 * <p>唯一的豁免：**相对路径且文件真实存在**时按源码递归加载。这是给 barrel
 * （`shared/types.ts` 现在只是 `export * from './types/xxx'`）用的 —— 子模块是
 * 同一个逻辑单元的一部分，让调用方逐个列出既无意义也太脆。非相对依赖仍然必须
 * 显式提供：递归加载会继承调用方的白名单（同一个单元共用一份），但不会放宽到
 * 「谁都能 require 任意包」。</p>
 */
exports.load = (file, dependencies, globals = {}) => {
  const compiled = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX }
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', ...Object.keys(globals), compiled)(name => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name]
    if (name.startsWith('.')) {
      const base = path.resolve(path.dirname(path.join(root, file)), name)
      const candidate = base.endsWith('.ts') ? base : base + '.ts'
      const indexCandidate = path.join(base, 'index.ts')
      const target = fs.existsSync(candidate) ? candidate : fs.existsSync(indexCandidate) ? indexCandidate : null
      if (target) {
        const rel = path.relative(root, target).split(path.sep).join('/')
        // 继承调用方的白名单：同一个逻辑单元里的子模块与本文件共用一份依赖视图。
        // 早期这里写死 { path, os, fs }，于是任何被间接引入且需要 electron 的子模块
        // 都会以 "Unexpected dependency: electron" 失败（2026-12-04 加 launchMode 时踩到）。
        return exports.load(rel, { path, os: require('node:os'), fs, ...dependencies }, globals)
      }
    }
    throw new Error('Unexpected dependency: ' + name)
  }, mod, mod.exports, ...Object.values(globals))
  return mod.exports
}
exports.deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
exports.tick = () => new Promise(resolve => setImmediate(resolve))
