#!/usr/bin/env node
// 生成更新清单签名密钥对（Ed25519）—— 设计 §7.1、UPDATE_SYSTEM_DESIGN_20261013.md
//
// 用法：node scripts/update-keys.mjs
// 产出：
//   scripts/.update-keys/private.pem   私钥（PKCS#8 PEM）—— 严禁提交/外发
//   scripts/.update-keys/public.pem    公钥（SPKI PEM）
//   并把公钥（SPKI/DER base64）自动回填到 src/main/updatePolicyPublicKey.ts
//
// 幂等：已存在 private.pem 时跳过生成（重复运行不会轮换密钥）。
// 安全：全程不把密钥内容打印到 stdout，只输出路径与指纹。

import { generateKeyPairSync } from 'node:crypto'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const keysDir = join(root, 'scripts', '.update-keys')
const privateKeyPath = join(keysDir, 'private.pem')
const publicKeyPath = join(keysDir, 'public.pem')
const publicKeyTsPath = join(root, 'src', 'main', 'updatePolicyPublicKey.ts')

mkdirSync(keysDir, { recursive: true })

let spkiDerB64
if (existsSync(privateKeyPath) && existsSync(publicKeyPath)) {
  spkiDerB64 = readFileSync(join(keysDir, 'public.der.b64'), 'utf-8').trim()
  console.log('[keys] 密钥对已存在，跳过生成（不轮换）')
} else {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  writeFileSync(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600
  })
  writeFileSync(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }))
  const der = publicKey.export({ type: 'spki', format: 'der' })
  spkiDerB64 = Buffer.from(der).toString('base64')
  writeFileSync(join(keysDir, 'public.der.b64'), spkiDerB64, 'utf-8')
  console.log('[keys] 已生成密钥对 →', keysDir)
}

// 回填公钥到客户端源码（只替换引号内内容，其余注释保留）
if (!existsSync(publicKeyTsPath)) {
  console.error('[keys] 未找到', publicKeyTsPath, '—— 请勿移动该文件')
  process.exit(1)
}
const ts = readFileSync(publicKeyTsPath, 'utf-8')
const next = ts.replace(
  /(export const UPDATE_POLICY_PUBLIC_KEY = ')[^']*(')/,
  `$1${spkiDerB64}$2`
)
if (next === ts) {
  console.warn('[keys] 公钥回填未命中替换点，请人工检查', publicKeyTsPath)
  process.exit(1)
}
writeFileSync(publicKeyTsPath, next, 'utf-8')

// 指纹：仅输出公钥指纹用于人工核对，不输出任何密钥内容
const fp = createHash('sha256').update(Buffer.from(spkiDerB64, 'base64')).digest('hex').slice(0, 16)
console.log('[keys] 公钥已回填 →', publicKeyTsPath)
console.log('[keys] 公钥指纹 sha256:', fp)
console.log('[keys] 提示：确认 scripts/.update-keys/ 已在 .gitignore 中')
