#!/usr/bin/env node
// 对更新清单与安装包做 Ed25519 签名（设计 §7.1）—— 发布流程第 4.5 步。
//
// 用法：node scripts/sign-update.mjs <release目录>
// 效果：
//   1) <dir>/policy.json、<dir>/latest.yml 各生成同名 .sig
//   2) <dir> 下每个安装包（*.exe / *.dmg / *.AppImage / *.deb / *.rpm）各生成 <文件名>.sig
// 所有 .sig 都是 Ed25519 raw 64 字节的 base64 文本，与对应文件一同上传静态源。
//
// 为什么安装包也要签：latest.yml 与安装包同源同批上传 —— 能换包的人也能换清单里的 sha512。
// 只签清单挡不住「连包带哈希一起换」，必须签安装包字节本身（客户端 update-downloaded 里校验）。
//
// 注意：先跑 sign，再上传；latest.yml 由 electron-builder 生成，policy.json
// 按 §3.2 契约手写/脚本生成 —— 两者的 .sig 都必须与最终上传内容逐字节一致，
// 若上传前又改了清单必须重新签名。

import { createPrivateKey, sign } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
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

// 安装包本体：客户端会在 update-downloaded 里按 <文件名>.sig 校验字节。
// 未签的安装包在客户端会被直接丢弃（fail-closed），所以这里找不到安装包也要报错。
const ARTIFACT_RE = /\.(exe|dmg|zip|AppImage|deb|rpm)$/i
const artifacts = readdirSync(targetDir).filter((f) => ARTIFACT_RE.test(f))
if (artifacts.length === 0) {
  console.error('[sign] 目录中没有安装包（*.exe 等）—— 客户端会拒绝安装未签名的更新')
  process.exit(1)
}
for (const name of artifacts) {
  const p = join(targetDir, name)
  const sig = sign(null, readFileSync(p), privateKey) // Ed25519: hash 算法传 null
  writeFileSync(`${p}.sig`, sig.toString('base64'), 'utf-8')
  signed++
  console.log(`[sign] ${name} → ${name}.sig (${sig.length}B)`)
}

if (signed === 0) {
  console.error('[sign] 目录中没有任何可签清单 —— 检查 release 目录路径')
  process.exit(1)
}
console.log(`[sign] 完成，共签 ${signed} 个文件；上传时 .sig 必须与对应文件同目录同名`)
