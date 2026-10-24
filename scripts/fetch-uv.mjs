#!/usr/bin/env node
/**
 * 打包前获取随包的 uv.exe（Python 运行时引导器）。
 *
 * 为什么要有这个脚本：
 *   uv.exe 约 31MB，直接入仓会让仓库体积随每次版本升级再叠 31MB，且历史永久变大。
 *   所以仓库只存获取脚本（`resources/vendor/` 已 gitignore），新机器首次打包前跑一次即可。
 *   这是 Electron 生态处理第三方二进制的常规做法（构建前置拉取，而非二进制入仓）。
 *
 * 用法：
 *   node scripts/fetch-uv.mjs                # 缺失或版本不符才下载
 *   node scripts/fetch-uv.mjs --force        # 无论是否存在都重下
 *   node scripts/fetch-uv.mjs --version 0.13.5
 *   node scripts/fetch-uv.mjs --check        # 只体检，不下载（CI 用）
 *
 * 环境变量：
 *   UV_RELEASE_BASE  覆盖下载地址前缀（内网镜像/CI 代理时用，如 https://ghproxy.net/https://github.com/astral-sh/uv/releases/download）
 *   NOVA_UV_VERSION  覆盖默认版本（等同 --version）
 *
 * 退出码：0 就绪 / 1 失败 / 2 缺失且本次不下载（--check 场景）
 */

import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import https from 'node:https'

/** 钉死版本：升级 uv 要显式改这里，避免不同开发机/打包机拿到不一致的二进制。 */
const DEFAULT_VERSION = '0.13.5'

/** 只支持打包目标平台（NSIS win-x64）；别的平台别猜 asset 名，直接报错。 */
const ASSET_NAME = 'uv-x86_64-pc-windows-msvc.zip'

const RELEASE_BASE =
  process.env.UV_RELEASE_BASE || 'https://github.com/astral-sh/uv/releases/download'

const here = dirname(fileURLToPath(import.meta.url))
const vendorDir = join(here, '..', 'resources', 'vendor')
const target = join(vendorDir, 'uv.exe')

const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const argValue = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1] : null
}

const wantVersion = argValue('--version') || process.env.NOVA_UV_VERSION || DEFAULT_VERSION

if (process.platform !== 'win32') {
  console.error(`[fetch-uv] 当前只打包 win-x64，未支持 ${process.platform}。请手动放置 resources/vendor/uv.exe。`)
  process.exit(1)
}

function localVersion() {
  if (!existsSync(target)) return null
  try {
    const out = execFileSync(target, ['--version'], { encoding: 'utf8' })
    const m = out.match(/uv\s+(\d+\.\d+\.\d+)/)
    return m ? m[1] : 'unknown'
  } catch {
    return 'unreadable'
  }
}

const current = localVersion()
if (current && current === wantVersion && !has('--force')) {
  console.log(`[fetch-uv] 已就绪：uv ${current}（${target}），跳过下载。`)
  process.exit(0)
}

if (has('--check')) {
  console.error(`[fetch-uv] 未就绪：期望 uv ${wantVersion}，实际 ${current ?? '缺失'}。`)
  process.exit(2)
}

if (current) {
  console.log(`[fetch-uv] 版本不符（现有 ${current}，需要 ${wantVersion}），重新下载。`)
}

/** 跟随重定向下载到内存。GitHub release 会 302 到 CDN。 */
function download(url, redirects = 0) {
  if (redirects > 5) return Promise.reject(new Error('重定向次数过多'))
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'user-agent': 'nova-fetch-uv' } }, (res) => {
        const { statusCode, headers } = res
        if (statusCode >= 300 && statusCode < 400 && headers.location) {
          res.resume()
          return download(new URL(headers.location, url).toString(), redirects + 1).then(resolve, reject)
        }
        if (statusCode !== 200) {
          res.resume()
          return reject(new Error(`下载失败：HTTP ${statusCode} <- ${url}`))
        }
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks)))
      })
      .on('error', reject)
  })
}

async function main() {
  mkdirSync(vendorDir, { recursive: true })
  const url = `${RELEASE_BASE}/${wantVersion}/${ASSET_NAME}`
  console.log(`[fetch-uv] 下载 ${url}`)
  const zip = await download(url)
  if (!zip.length) throw new Error('下载内容为空')

  const tmpDir = join(vendorDir, `.tmp-${Date.now()}`)
  const zipPath = join(tmpDir, ASSET_NAME)
  mkdirSync(tmpDir, { recursive: true })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(zipPath, zip)

  try {
    // Windows 10+ 自带 bsdtar，可直接解 zip，不必再引 zip 库。
    execFileSync('tar', ['-xf', zipPath, '-C', tmpDir], { stdio: 'pipe' })
    const extracted = join(tmpDir, 'uv.exe')
    if (!existsSync(extracted)) throw new Error('压缩包内未找到 uv.exe')
    // 先写临时名再原子改名，避免解包中途失败留下半个 exe。
    const staged = join(tmpDir, 'uv.staged.exe')
    renameSync(extracted, staged)
    renameSync(staged, target)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  const got = localVersion()
  if (got !== wantVersion) {
    throw new Error(`解包后版本校验失败：期望 ${wantVersion}，实际 ${got}`)
  }
  const mb = (statSync(target).size / 1024 / 1024).toFixed(1)
  console.log(`[fetch-uv] 就绪：uv ${got}（${mb}MB）-> ${target}`)
}

main().catch((err) => {
  console.error(`[fetch-uv] 失败：${err.message}`)
  console.error('[fetch-uv] 若网络受限，可手动下载后放到 resources/vendor/uv.exe：')
  console.error(`[fetch-uv]   ${RELEASE_BASE}/${wantVersion}/${ASSET_NAME}`)
  process.exit(1)
})
