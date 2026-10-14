#!/usr/bin/env node
// 对更新清单做 Ed25519 签名（设计 §7.1）—— 发布流程第 4.5 步。
//
// 用法：node scripts/sign-update.mjs <release目录>
// 效果：对 <dir>/policy.json 与 <dir>/latest.yml 各生成同名 .sig 文件
//       （Ed25519 raw 64 字节的 base64 文本），与清单一同上传静态源。
//
// 注意：先跑 sign，再上传；latest.yml 由 electron-builder 生成，policy.json
// 按 §3.2 契约手写/脚本生成 —— 两者的 .sig 都必须与最终上传内容逐字节一致，
// 若上传前又改了清单必须重新签名。

import { createPrivateKey, sign } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const privateKeyPath = join(root, 'scripts', '.update-keys', 'private.pem')

if (!existsSync(privateKeyPath)) {
  console.error('[sign] 未找到私钥，请先运行 node scripts/update-keys.mjs')
  process.exit(1)
}
const targetDir = process.argv[2]
if (!targetDir) {
  console.error('[sign] 用法: node scripts/sign-update.mjs <release目录>')
  process.exit(1)
}

const privateKey = createPrivateKey(readFileSync(privateKeyPath, 'utf-8'))
let signed = 0
for (const name of ['policy.json', 'latest.yml']) {
  const p = join(targetDir, name)
  if (!existsSync(p)) {
    console.warn(`[sign] 跳过 ${name}（不存在）`)
    continue
  }
  const sig = sign(null, readFileSync(p), privateKey) // Ed25519: hash 算法传 null
  writeFileSync(`${p}.sig`, sig.toString('base64'), 'utf-8')
  signed++
  console.log(`[sign] ${name} → ${name}.sig (${sig.length}B)`)
}

if (signed === 0) {
  console.error('[sign] 目录中没有任何可签清单 —— 检查 release 目录路径')
  process.exit(1)
}
console.log(`[sign] 完成，共签 ${signed} 个文件；上传时 .sig 必须与清单同目录同名`)
