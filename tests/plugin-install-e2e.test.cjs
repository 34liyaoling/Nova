'use strict'
/**
 * 安装器真实链路 e2e（默认跳过，设 NOVA_NETWORK_TESTS=1 才跑）。
 *
 * 覆盖：真实 https 归档 → sha256/大小校验 → 解压子目录 → 原子落盘到租户目录
 * → 写本机索引 → 卸载清理。依赖 GitHub codeload 网络，故不放进默认 CI。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const NETWORK = process.env.NOVA_NETWORK_TESTS === '1'
const DEVICE = '11111111-1111-1111-1111-111111111111'
const USER = 2

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-e2e-install-'))

const novaPaths = {
  pluginRoot: ({ userId, deviceId }) => path.join(root, 'plugins', String(userId), deviceId),
  legacyPluginRoot: ({ userId, deviceId }) => path.join(root, 'legacy', String(userId), deviceId),
  installedPluginsFile: ({ userId, deviceId }) =>
    path.join(root, 'config', String(userId), deviceId, 'installed-plugins.json'),
  pluginConfigFile: ({ userId, deviceId }) =>
    path.join(root, 'config', String(userId), deviceId, 'plugin-config.json'),
  legacyPluginConfigFile: ({ userId, deviceId }) =>
    path.join(root, 'legacy-config', String(userId), deviceId, 'plugin-config.json'),
  marketCacheRoot: () => path.join(root, 'cache', 'market'),
  binaryCacheRoot: () => path.join(root, 'cache', 'bin'),
  legacyMarketCacheRoot: () => path.join(root, 'legacy-cache'),
  legacyMcpConfigPath: () => path.join(root, 'mcp.json')
}

const mcpStub = {
  mcpManager: { attach: async () => ({ ok: true }), detach: () => undefined },
  loadTenantConfig: () => ({ servers: {} }),
  saveTenantConfig: (_tenant, config) => {
    const file = path.join(root, 'config', String(USER), DEVICE, 'plugin-config.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(config, null, 2))
    return file
  }
}

const installer = load('src/main/plugins/installer.ts', {
  crypto: require('node:crypto'),
  fs,
  'fs/promises': fsp,
  path,
  '../paths/novaPaths': novaPaths,
  '../deviceId': { getDeviceId: () => DEVICE },
  '../mcp/McpManager': mcpStub,
  './archive': load('src/main/plugins/archive.ts', {
    fs,
    'fs/promises': fsp,
    path,
    // load-ts 不做 esModuleInterop：按 Vite 的 interop 结果提供 default。
    'adm-zip': { __esModule: true, default: require('adm-zip') }
  }),
  './atomicSwap': load('src/main/plugins/atomicSwap.ts', { fs, 'fs/promises': fsp, path }),
  './binaries': load('src/main/plugins/binaries.ts', {
    crypto: require('node:crypto'),
    fs,
    'fs/promises': fsp,
    path
  }),
  './installIndex': load('src/main/plugins/installIndex.ts', {
    fs,
    'fs/promises': fsp,
    path
  }),
  '../security/externalUrl': load('src/main/security/externalUrl.ts', {
    'node:url': require('node:url')
  })
})

test('真实归档：下载 → 校验 → 解压 → 落盘 → 索引 → 卸载', { skip: !NETWORK }, async () => {
  const manifest = {
    kind: 'skill',
    archiveUrl:
      'https://codeload.github.com/anthropics/skills/zip/dbd4588f9e1033efb41dad4bef2f7947c8993d44',
    archiveSha256: '2f81fe0297244f9e4fa7673f17a0196009657a08bd1094e9e673c70163ce7d6e',
    archiveSize: 4343662,
    path: 'skills/docx'
  }

  const installed = await installer.installPlugin(USER, 'skill.docx', '1.0.0', 'docx', manifest)
  assert.equal(installed.ok, true, installed.error)

  const skillsDir = path.join(novaPaths.pluginRoot({ userId: USER, deviceId: DEVICE }), 'skills')
  assert.equal(fs.existsSync(path.join(skillsDir, 'docx', 'SKILL.md')), true)

  const index = JSON.parse(fs.readFileSync(novaPaths.installedPluginsFile({ userId: USER, deviceId: DEVICE }), 'utf-8'))
  assert.equal(index.plugins['skill.docx'].version, '1.0.0')

  const removed = await installer.uninstallPlugin(USER, 'skill.docx', 'docx', 'skill')
  assert.equal(removed.ok, true, removed.error)
  assert.equal(fs.existsSync(path.join(skillsDir, 'docx')), false)

  const after = JSON.parse(fs.readFileSync(novaPaths.installedPluginsFile({ userId: USER, deviceId: DEVICE }), 'utf-8'))
  assert.equal('skill.docx' in after.plugins, false)
})

test('全局回归：46MB 整仓技能（video-shotcraft）仍可安装', { skip: !NETWORK }, async () => {
  const manifest = {
    kind: 'skill',
    archiveUrl:
      'https://codeload.github.com/Vincentwei1021/video-shotcraft/zip/1266a3ec4831289c4d893d42dd5102723658039a',
    archiveSha256: '576d7fd06fd9b586cb0dec134e05381a7710e95945386969b9d74185370e5fa2',
    archiveSize: 48300535,
    path: ''
  }
  const installed = await installer.installPlugin(
    USER,
    'skill.video-shotcraft',
    '2026.10',
    'video-shotcraft',
    manifest
  )
  assert.equal(installed.ok, true, installed.error)

  const skillsDir = path.join(novaPaths.pluginRoot({ userId: USER, deviceId: DEVICE }), 'skills')
  assert.equal(fs.existsSync(path.join(skillsDir, 'video-shotcraft', 'SKILL.md')), true)

  const removed = await installer.uninstallPlugin(
    USER,
    'skill.video-shotcraft',
    'video-shotcraft',
    'skill'
  )
  assert.equal(removed.ok, true, removed.error)
})

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true })
})
