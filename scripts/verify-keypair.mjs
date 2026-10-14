#!/usr/bin/env node
// 校验清单签名密钥对与客户端内置公钥是否配对一致。
//
// 用法：node scripts/verify-keypair.mjs
// 场景：发布前自检；或排查「更新验签总失败」——第一件事就是跑它。
//
// 校验三层：
//   1. 私钥 ↔ 从私钥数学导出的公钥（同一对，恒真，用于锚定）
//   2. 私钥导出的公钥 ↔ 客户端源码内置公钥（逐字节比对，防"重生成后忘记回填"）
//   3. 真实签名往返：私钥签一段测试数据 → 客户端公钥验签（端到端语义验证）
//
// 输出只含结论与公钥指纹，不打印任何私钥内容。

import { createPrivateKey, createPublicKey, createHash, sign, verify } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const keysDir = join(root, 'scripts', '.update-keys')
let failed = false

// 1. 私钥侧存在性
const privPath = join(keysDir, 'private.pem')
if (!existsSync(privPath)) {
  console.error('[verify] ❌ 找不到私钥 scripts/.update-keys/private.pem —— 先运行 node scripts/update-keys.mjs')
  process.exit(1)
}
const priv = createPrivateKey(readFileSync(privPath, 'utf-8'))
const pubFromPriv = createPublicKey(priv)
console.log('[verify] 私钥读取成功（内容未输出）')

// 2. 客户端内置公钥
const tsPath = join(root, 'src', 'main', 'updatePolicyPublicKey.ts')
const ts = readFileSync(tsPath, 'utf-8')
const m = ts.match(/UPDATE_POLICY_PUBLIC_KEY = '([^']*)'/)
if (!m || !m[1]) {
  console.error('[verify] ❌ 客户端源码公钥为空（未回填）——运行 node scripts/update-keys.mjs 回填')
  process.exit(1)
}
const pubInClient = createPublicKey({
  key: Buffer.from(m[1], 'base64'),
  format: 'der',
  type: 'spki'
})

// 3. 配对比对：从私钥导出的公钥 vs 客户端内置公钥（同格式逐字节比）
const derFromPriv = pubFromPriv.export({ type: 'spki', format: 'der' })
const derInClient = pubInClient.export({ type: 'spki', format: 'der' })
const paired = Buffer.compare(derFromPriv, derInClient) === 0
const fp = createHash('sha256').update(derInClient).digest('hex').slice(0, 16)

if (paired) {
  console.log('[verify] ✅ 配对一致：本地私钥 ↔ 客户端内置公钥 是同一对')
} else {
  console.error('[verify] ❌ 不配对！本地私钥与客户端内置公钥不是一对——按此状态发布，所有用户验签必失败')
  console.error('[verify]    处理：重跑 node scripts/update-keys.mjs 回填公钥（或换回旧 private.pem）')
  failed = true
}

// 4. 指纹核对（checklist 第 9 节基准）
console.log(`[verify] 客户端公钥指纹: ${fp}（checklist 基准: 2350dfa20df79d5b）`)
if (fp !== '2350dfa20df79d5b') {
  console.warn('[verify] ⚠️ 指纹与 checklist 基准不符——若为有意轮换请同步更新基准值')
}

// 5. 端到端签名往返自检
const msg = Buffer.from('nova-keypair-selftest')
const sig = sign(null, msg, priv)
const ok = verify(null, msg, pubInClient, sig)
if (ok) {
  console.log('[verify] ✅ 签名往返自检通过（私钥签 → 客户端公钥验）')
} else {
  console.error('[verify] ❌ 签名往返自检失败')
  failed = true
}

process.exit(failed ? 1 : 0)
