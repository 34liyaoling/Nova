'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { generateKeyPairSync, sign } = require('node:crypto')
const { load } = require('./helpers/load-ts.cjs')

const { verifyArtifactSignature } = load('src/main/updateArtifactSignature.ts', {
  'node:crypto': require('node:crypto'),
  'node:fs': require('node:fs')
})

/** 造一个假安装包 + 一对 Ed25519 密钥（与发布脚本 update-keys.mjs 同格式：SPKI base64）。 */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-artifact-'))
  const file = path.join(dir, 'Nova-1.0.2-setup.exe')
  fs.writeFileSync(file, Buffer.from('fake installer bytes for signature test'))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  return { dir, file, privateKey, pubB64 }
}

const sigOf = (file, privateKey) => sign(null, fs.readFileSync(file), privateKey).toString('base64')

test('签名与文件字节一致时通过', () => {
  const { dir, file, privateKey, pubB64 } = fixture()
  const result = verifyArtifactSignature(file, sigOf(file, privateKey), pubB64)
  assert.deepEqual(result, { ok: true })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('安装包被改动一个字节即拒绝（这就是防换包的核心）', () => {
  const { dir, file, privateKey, pubB64 } = fixture()
  const sig = sigOf(file, privateKey)
  // 模拟「服务器上的安装包被替换成恶意版本」，签名还是原来那份
  const tampered = Buffer.from(fs.readFileSync(file))
  tampered[tampered.length - 1] ^= 0x01
  fs.writeFileSync(file, tampered)

  const result = verifyArtifactSignature(file, sig, pubB64)
  assert.equal(result.ok, false)
  assert.match(result.reason, /不匹配/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('用别的私钥签名不通过（攻击者换不了内置公钥信任的签名）', () => {
  const { dir, file, pubB64 } = fixture()
  const other = generateKeyPairSync('ed25519')
  const result = verifyArtifactSignature(file, sigOf(file, other.privateKey), pubB64)
  assert.equal(result.ok, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('公钥或签名为空时明确失败，而不是静默放行', () => {
  const { dir, file, privateKey, pubB64 } = fixture()
  const sig = sigOf(file, privateKey)
  assert.equal(verifyArtifactSignature(file, sig, '').ok, false, '公钥为空必须失败')
  assert.equal(verifyArtifactSignature(file, '', pubB64).ok, false, '签名为空必须失败')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('安装包不存在时报可读原因', () => {
  const { dir, privateKey, pubB64 } = fixture()
  const result = verifyArtifactSignature(path.join(dir, 'missing.exe'), 'AAAA', pubB64)
  assert.equal(result.ok, false)
  assert.match(result.reason, /读取安装包失败/)
  fs.rmSync(dir, { recursive: true, force: true })
})
