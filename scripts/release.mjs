#!/usr/bin/env node
// Nova 一键发版：打包 → 生成清单 → 签名 → 上传 → 校验。
//
// 用法（在 Nova/ 目录下）：
//   node scripts/release.mjs                         # 完整流程
//   node scripts/release.mjs --note "修复 xxx"        # 带本次更新说明
//   node scripts/release.mjs --min-version 1.0.1     # 指定强制线（默认沿用上一份 policy）
//   node scripts/release.mjs --skip-build            # 复用 release3/ 里已有产物（重传/补清单）
//   node scripts/release.mjs --dry-run               # 只做本地准备，不上传
//
// 环境变量：
//   NOVA_SSH_KEY   私钥路径，默认 ~/.ssh/id_nova_prod（可用环境变量覆盖）
//   NOVA_SSH_HOST  目标主机（必填，如 root@your-server）
//   NOVA_UPDATE_KEY 更新签名私钥路径，默认 scripts/.update-keys/private.pem
//
// 设计要点（见 docs 里 update 系统设计 §5.1 的发布顺序）：
//   1. 安装包与 blockmap 先传（对用户无感知），最后才切 latest.yml —— 中途失败不会让
//      客户端看到「新清单 + 缺包」的半套状态；
//   2. 官网不再需要重建：页面运行时读 www 上的 /downloads/latest.json，
//      安装包只存在更新源一份（官网按钮直链过去）。发版只动两个小 JSON。

import { spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
// 默认 release3：release/ 常被运行中的客户端锁住。
// 若上一份产物的 app.asar 被 Defender / 索引服务扫描占住（表现为
// "The process cannot access the file because it is being used by another process"，
// 此时连重命名目录都会被拒），用 NOVA_OUT_DIR 换一个新目录即可绕开。
const OUT_DIR = process.env.NOVA_OUT_DIR
  ? join(root, process.env.NOVA_OUT_DIR)
  : join(root, 'release3')
const SSH_KEY = process.env.NOVA_SSH_KEY ?? join(homedir(), '.ssh', 'id_nova_prod')
const SSH_HOST = process.env.NOVA_SSH_HOST ?? ''
if (!SSH_HOST) {
  console.error('[release] 请先设置环境变量 NOVA_SSH_HOST（目标主机，如 root@your-server）')
  process.exit(1)
}
const UPDATE_BASE = 'https://dl.thenova.fun/updates/win/stable'
const REMOTE_UPDATE_DIR = '/var/www/nova-updates/updates/win/stable'
const REMOTE_SITE_DIR = '/opt/nova/website/dist'
const REMOTE_SITE_DOWNLOAD_DIR = `${REMOTE_SITE_DIR}/downloads`
// 私钥默认放打包机本地；本机私钥只在 U 盘上，用 NOVA_UPDATE_KEY 指过去，不复制任何副本
const PRIVATE_KEY = process.env.NOVA_UPDATE_KEY ?? join(root, 'scripts', '.update-keys', 'private.pem')
const POLICY_BASELINE = join(root, 'deploy', 'policy.json')

// ── 参数 ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const value = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const dryRun = flag('dry-run')
const skipBuild = flag('skip-build')
const force = flag('force')

const log = (msg) => console.log(msg)
const fail = (msg) => {
  console.error(`\n[x] ${msg}`)
  process.exit(1)
}

// ── 0. 前置检查 ─────────────────────────────────────────────────────────────
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'))
const version = pkg.version
const exeName = `Nova-${version}-setup.exe`
const exePath = join(OUT_DIR, exeName)

if (!existsSync(PRIVATE_KEY)) fail(`缺少签名私钥：${PRIVATE_KEY}`)

if (!skipBuild && process.platform === 'win32') {
  // 运行中的客户端会锁住 asar，electron-builder 会以 "file is being used by another
  // process" 失败 —— 提前拦掉，比让构建跑两分钟后失败好。
  const probe = spawnSync('tasklist', ['/FI', 'IMAGENAME eq Nova.exe'], { encoding: 'utf-8' })
  if ((probe.stdout ?? '').includes('Nova.exe')) {
    if (!force) fail('检测到 Nova.exe 正在运行，请先退出客户端再发版（或加 --force 忽略）')
    log('[!] Nova.exe 在运行，按 --force 继续（构建可能因文件占用失败）')
  }
}

log(`\n=== Nova ${version} 发版${dryRun ? '（dry-run，不上传）' : ''} ===\n`)

// ── 1. 构建 ─────────────────────────────────────────────────────────────────
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', shell: true, cwd: root, ...opts })
  if (res.status !== 0) fail(`命令失败：${cmd} ${args.join(' ')}`)
}

if (skipBuild) {
  if (!existsSync(exePath)) fail(`--skip-build 但找不到产物：${exePath}`)
  log(`[1/6] 跳过构建，复用 ${exeName}`)
} else {
  log('[1/6] 构建渲染层与主进程…')
  run('npx', ['electron-vite', 'build'])
  // 产物自检：1.0.7 就是「源码正确、产物被编译错位」导致整条发送链路挂掉的，
  // 这类坑 dev/tsc 全绿，只有打包后才暴露 —— 必须在打包前卡住。
  run('node', ['scripts/verify-bundle.mjs'])
  log('[2/6] 打包安装包（约 2 分钟）…')
  run('npx', [
    'electron-builder',
    '--win',
    '--publish',
    'never',
    `--config.directories.output=${OUT_DIR}`
  ])
}

if (!existsSync(exePath)) fail(`未找到安装包：${exePath}`)
const exeBytes = readFileSync(exePath)
const sha256 = createHash('sha256').update(exeBytes).digest('hex')
const sha512 = createHash('sha512').update(exeBytes).digest('base64')
log(`      安装包 ${exeName} · ${exeBytes.length}B · sha256 ${sha256.slice(0, 16)}…`)

// ── 2. 策略与清单 ───────────────────────────────────────────────────────────
log('[3/6] 生成 policy.json 与 latest.json…')

// minVersion 默认沿用上一份（改强制线是高风险动作，必须显式传参）
const baseline = existsSync(POLICY_BASELINE)
  ? JSON.parse(readFileSync(POLICY_BASELINE, 'utf-8'))
  : { minVersion: '1.0.1' }
const minVersion = value('min-version', baseline.minVersion ?? '1.0.1')
const note = value('note', '')
const title = value('title', `${version} 版本发布`)

const policy = {
  policyVersion: 1,
  channel: 'stable',
  latestVersion: version,
  minVersion,
  maintenance: false,
  checkIntervalMinutes: 240,
  announcement: {
    id: `rel-${version}`,
    title,
    body: note || `${version} 版本发布，建议更新以获得最新修复。`,
    url: `https://www.thenova.fun/release-notes/${version}`
  }
}
writeFileSync(join(OUT_DIR, 'policy.json'), `${JSON.stringify(policy, null, 2)}\n`, 'utf-8')

const latest = {
  version,
  fileName: exeName,
  url: `${UPDATE_BASE}/${exeName}`,
  size: exeBytes.length,
  sha256,
  releaseDate: new Date().toISOString()
}
// 官网同源读取（www/downloads/latest.json）；更新源上也放一份，供其它消费者使用
writeFileSync(join(OUT_DIR, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`, 'utf-8')

// 同步回仓库里的官网清单。仓库这份有两个用途，缺任一个都会出事：
//   1. 构建期预渲染：prerender.mjs 从 dist/downloads/latest.json 取版本号写 JSON-LD
//      （爬虫不执行 JS，所以这个值错了就是对外报错版本）；
//   2. fetch 失败兜底：页面运行时取不到线上清单时用它。
// 只推服务器不回写仓库的话，下一次重建官网会把线上版本号打回旧值
// （2026-12-06 审计发现：线上 1.0.18，仓库里还停在 1.0.10）。
const SITE_MANIFEST = join(root, '..', 'website', 'public', 'downloads', 'latest.json')
if (existsSync(dirname(SITE_MANIFEST))) {
  writeFileSync(SITE_MANIFEST, `${JSON.stringify(latest, null, 2)}\n`, 'utf-8')
  log('      已同步仓库内官网清单 website/public/downloads/latest.json')
} else {
  log('      [warn] 未找到 website/public/downloads，跳过仓库清单同步')
}

// latest.yml 由 electron-builder 生成，这里只核对它与实际字节一致
const latestYml = join(OUT_DIR, 'latest.yml')
if (!existsSync(latestYml)) fail('缺少 latest.yml（electron-builder 未产出）')
const yml = readFileSync(latestYml, 'utf-8')
if (!yml.includes(version) || !yml.includes(sha512)) {
  fail('latest.yml 与安装包字节不一致 —— 产物可能是旧的，请重新构建')
}

// ── 3. 签名 ─────────────────────────────────────────────────────────────────
log('[4/6] 签名（policy.json / latest.yml / 安装包）…')
const privateKey = createPrivateKey(readFileSync(PRIVATE_KEY, 'utf-8'))
for (const name of ['policy.json', 'latest.yml', exeName]) {
  const data = readFileSync(join(OUT_DIR, name))
  writeFileSync(join(OUT_DIR, `${name}.sig`), sign(null, data, privateKey).toString('base64'), 'utf-8')
}
log('      3 个签名已生成')

// ── 4. 上传 ─────────────────────────────────────────────────────────────────
const scpOpts = ['-i', SSH_KEY, '-o', 'UserKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=no']

function scp(localFiles, remoteDir) {
  if (dryRun) {
    log(`      [dry-run] scp → ${remoteDir}: ${localFiles.join(', ')}`)
    return
  }
  const res = spawnSync('scp', [...scpOpts, ...localFiles, `${SSH_HOST}:${remoteDir}/`], {
    stdio: 'inherit'
  })
  if (res.status !== 0) fail(`上传失败：${remoteDir}`)
}

function ssh(command) {
  if (dryRun) return ''
  const res = spawnSync('ssh', [...scpOpts, SSH_HOST, command], { encoding: 'utf-8' })
  if (res.status !== 0) fail(`远程命令失败：${command}`)
  return res.stdout ?? ''
}

if (!dryRun) {
  ssh(`mkdir -p ${REMOTE_UPDATE_DIR} ${REMOTE_SITE_DOWNLOAD_DIR}`)
}

log('[5/6] 上传安装包、blockmap 与签名（此时客户端还看不到新清单）…')
scp(
  [exePath, `${exePath}.sig`, join(OUT_DIR, `${exeName}.blockmap`)].filter((p) => existsSync(p)),
  REMOTE_UPDATE_DIR
)

log('[6/6] 切换清单（此刻起客户端开始收到新版本）…')
scp([join(OUT_DIR, 'policy.json'), join(OUT_DIR, 'policy.json.sig')], REMOTE_UPDATE_DIR)
scp([latestYml, `${latestYml}.sig`], REMOTE_UPDATE_DIR)
// 官网清单：两个位置各一份（www 同源读取，更新源备用）
scp([join(OUT_DIR, 'latest.json')], REMOTE_UPDATE_DIR)
scp([join(OUT_DIR, 'latest.json')], REMOTE_SITE_DOWNLOAD_DIR)
// 页面里的 JSON-LD softwareVersion 是构建期写死的（搜索引擎读的静态数据）。
// 官网不重建了，这里顺手把它改掉 —— 只动这一个字段，不碰其它内容。
ssh(
  `sed -i 's/"softwareVersion": "[0-9.]*"/"softwareVersion": "${version}"/' ` +
    `${REMOTE_SITE_DIR}/index.html ${REMOTE_SITE_DIR}/en/index.html`
)

// ── 5. 校验 ─────────────────────────────────────────────────────────────────
if (!dryRun) {
  log('\n校验远端字节…')
  const remoteSha = ssh(`sha256sum ${REMOTE_UPDATE_DIR}/${exeName} | cut -d" " -f1`).trim()
  if (remoteSha !== sha256) fail(`远端安装包哈希不一致：${remoteSha} != ${sha256}`)
  log('      远端 sha256 与本地一致 ✓')

  const head = ssh(`curl -s -o /dev/null -w "%{http_code}" ${UPDATE_BASE}/latest.yml`)
  log(`      ${UPDATE_BASE}/latest.yml → ${head.trim()}`)
}

// 把本次清单落到 deploy/ 作为下一份基线（minVersion 沿用逻辑依赖它）
copyFileSync(join(OUT_DIR, 'policy.json'), POLICY_BASELINE)
mkdirSync(join(root, 'release'), { recursive: true })

log(`
✔ ${version} 发布完成${dryRun ? '（dry-run，未上传）' : ''}

  客户端：已装旧版的用户下一次检查更新即可升级（策略 minVersion=${minVersion}${minVersion === version ? '，强制' : '，非强制'}）
  官网： 无需重建 —— 页面运行时读 /downloads/latest.json，已随本次更新
  回滚：  把上一份 latest.yml / policy.json 覆盖回服务器即可（不要回滚 git）

  真机验证：
    1) 打开旧版客户端 → 设置 → 更新 → 检查更新
    2) curl -sI ${UPDATE_BASE}/latest.yml | grep -i cache-control   # 应为 no-cache
`)
