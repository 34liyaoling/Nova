/**
 * Python 运行时安装器（P1）。
 *
 * <p>设计要点，每条都对应一个真实踩过的坑：</p>
 *
 * <ol>
 *   <li><b>用随包的 uv 引导，不自研下载器</b>：uv 单文件、自带校验与解压、且是
 *       python-build-standalone 的官方消费方。自研等于重写半个 uv 还得自己修 bug。</li>
 *   <li><b>必须传 `--no-bin`</b>：否则 uv 会往 `~/.local/bin` 写 shim，违背"不污染用户环境"。
 *       实测确认过这一点。</li>
 *   <li><b>必须指镜像</b>：GitHub 在国内不可用（实测慢 20 倍且频繁中断）。</li>
 *   <li><b>原子落指针</b>：先装到 `versions/<ver>`，冒烟通过后才写 `current`。
 *       绝不能出现"current 指向残缺目录"——那会让用户陷入"重装也修不好"。</li>
 *   <li><b>失败不留半成品</b>：失败时删掉本次新建的版本目录。</li>
 * </ol>
 */
import { app } from 'electron'
import { spawn } from 'child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync
} from 'fs'
import { dirname, join } from 'path'
import { watchMainThreadLag, timed } from './diagnostics'
import { buildCommandEnv } from './env'
import { invalidateEnvBlock } from './envBlock'
import { invalidateProbe } from './probe'
import {
  acquireInstallLock,
  currentVersion,
  runtimesRoot,
  versionsDir,
  writeCurrentPointerAt
} from './layout'

/** 镜像地址。uv 会拼成 `<mirror>/<tag>/<file>`，故这里不要带尾斜杠。 */
export const PYTHON_MIRROR = 'https://dl.thenova.fun/runtimes'

/** 默认安装的 Python 次版本（不是补丁版本——补丁由 uv 决定）。 */
const DEFAULT_PYTHON_VERSION = '3.13'

const INSTALL_TIMEOUT_MS = 15 * 60 * 1000
/** 解压后约 67MB，留足余量；低于这个值直接失败，别装到一半炸。 */
const MIN_FREE_BYTES = 500 * 1024 * 1024

// 契约类型放 shared：IPC 两侧共用一份，避免渲染层与主进程各写一遍而漂移。
import type {
  RuntimeInstallErrorCode,
  RuntimeInstallPhase,
  RuntimeInstallProgress,
  RuntimeInstallResult
} from '../../shared/types'

type InstallPhase = RuntimeInstallPhase
type InstallErrorCode = RuntimeInstallErrorCode
type InstallProgress = RuntimeInstallProgress
type InstallResult = RuntimeInstallResult

export interface InstallOptions {
  /** 取消信号：用户点"取消安装"或关闭窗口时触发。 */
  signal?: AbortSignal
  onProgress?: (p: InstallProgress) => void
  /** 测试用：覆盖安装目录，避免污染真实运行时目录。 */
  installDir?: string
  /** 测试用：覆盖 uv 可执行文件路径。 */
  uvPath?: string
}

/**
 * 定位随包的 uv。
 *
 * <p>打包后是 `resources/vendor/uv.exe`；开发态是项目根的 `resources/vendor/uv.exe`。
 * 允许用 `NOVA_UV_PATH` 覆盖，方便本地换版本验证。</p>
 */
export function resolveUvPath(override?: string): string | null {
  const candidates = [
    override,
    process.env.NOVA_UV_PATH,
    app?.isPackaged ? join(process.resourcesPath, 'vendor', 'uv.exe') : null,
    join(app?.getAppPath?.() ?? process.cwd(), 'resources', 'vendor', 'uv.exe'),
    join(process.resourcesPath ?? '', 'vendor', 'uv.exe')
  ].filter((p): p is string => Boolean(p))

  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

/**
 * 安装 Python 到 Nova 私有目录。
 *
 * <p>全程不抛异常：所有失败都折成 `{ok:false, code}`，让 UI 能按码表出文案。</p>
 */
export async function installPython(opts: InstallOptions = {}): Promise<InstallResult> {
  watchMainThreadLag('runtime-install')
  const version = DEFAULT_PYTHON_VERSION
  const targetDir = opts.installDir ?? versionsDir('python')
  const progress = (phase: InstallPhase, message: string): void => {
    try {
      opts.onProgress?.({ phase, message })
    } catch {
      /* 进度回调异常不影响安装 */
    }
  }

  // ── 1. 前置检查 ────────────────────────────────────────────────────────
  progress('preparing', '检查安装组件…')
  const uv = resolveUvPath(opts.uvPath)
  if (!uv) {
    return { ok: false, code: 'UV_NOT_FOUND', message: '安装组件 uv 缺失，请重新安装 Nova' }
  }

  const free = await timed('statfs', () => freeBytes(runtimesRoot()))
  if (free !== null && free < MIN_FREE_BYTES) {
    return {
      ok: false,
      code: 'DISK_FULL',
      message: `磁盘空间不足，需要至少 ${Math.round(MIN_FREE_BYTES / 1024 / 1024)}MB`
    }
  }

  // ── 2. 持锁（并发安装会互相踩 versions 目录）──────────────────────────
  const lock = await timed('acquire-lock', () => acquireInstallLock('python'))
  if (!lock) {
    // 拿不到锁通常意味着"别人正在装"。如果此时已有可用版本，直接当成功返回。
    const existing = currentVersion('python')
    if (existing) {
      return {
        ok: true,
        version: existing,
        pythonPath: join(versionsDir('python'), existing, exeName('python'))
      }
    }
    return { ok: false, code: 'LOCK_TIMEOUT', message: '另一个安装任务正在进行，请稍后重试' }
  }

  const before = new Set(listVersionDirs(targetDir))
  try {
    if (opts.signal?.aborted) {
      return { ok: false, code: 'CANCELLED', message: '已取消' }
    }

    // ── 3. 调 uv 下载 + 解压 ────────────────────────────────────────────
    progress('downloading', '正在下载 Python（约 21MB）…')
    mkdirSync(targetDir, { recursive: true })

    const env: NodeJS.ProcessEnv = await timed('build-env', () => ({
      ...buildCommandEnv(),
      // 覆盖为本次目标目录（测试时可能是临时目录）。
      UV_PYTHON_INSTALL_DIR: targetDir,
      UV_PYTHON_INSTALL_MIRROR: PYTHON_MIRROR,
      UV_CACHE_DIR: join(runtimesRoot(), 'packages'),
      // 关掉进度条：uv 的 TUI 输出在管道里既不可读也解析不稳。
      UV_NO_PROGRESS: '1'
    }))

    const run = await runUv(uv, ['python', 'install', version, '--no-bin'], env, opts.signal)
    if (run.cancelled) return { ok: false, code: 'CANCELLED', message: '已取消' }
    if (run.timedOut) return { ok: false, code: 'TIMEOUT', message: '安装超时（15 分钟）' }
    if (run.code !== 0) {
      // uv 把失败原因写在 stderr，原样带出去便于排查；不泄漏用户路径以外的信息。
      return {
        ok: false,
        code: 'DOWNLOAD_FAILED',
        message: firstMeaningfulLine(run.stderr) || `安装失败（退出码 ${run.code}）`
      }
    }

    // ── 4. 找到刚解压出来的版本目录 ──────────────────────────────────────
    const created = listVersionDirs(targetDir).filter((d) => !before.has(d))
    const installed = pickInstalledDir(created.length > 0 ? created : listVersionDirs(targetDir), targetDir)
    if (!installed) {
      return { ok: false, code: 'INSTALL_FAILED', message: '安装完成但未找到 Python 目录' }
    }
    const pythonExe = join(targetDir, installed, exeName('python'))

    // ── 5. 冒烟测试：能起、且 ssl/sqlite3 可用 ──────────────────────────
    progress('verifying', '验证 Python 可用性…')
    const smoke = await timed('smoke-test', () => smokeTest(pythonExe))
    if (!smoke.ok) {
      cleanupCreated(targetDir, before)
      return {
        ok: false,
        code: 'INSTALL_FAILED',
        message: `Python 安装后无法运行：${smoke.detail}`
      }
    }

    // ── 6. 原子落指针 + 失效缓存 ────────────────────────────────────────
    progress('activating', '启用新版本…')
    // 指针写在 installDir 的同级（正常情况就是 <runtime>/current，测试时是临时目录）。
    writeCurrentPointerAt(dirname(targetDir), installed)
    invalidateProbe()
    invalidateEnvBlock()

    progress('done', `Python ${smoke.version} 已就绪`)
    return { ok: true, version: installed, pythonPath: pythonExe }
  } catch (error) {
    cleanupCreated(targetDir, before)
    return {
      ok: false,
      code: 'INSTALL_FAILED',
      message: error instanceof Error ? error.message : String(error)
    }
  } finally {
    lock.release()
  }
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

interface UvRunResult {
  code: number | null
  stdout: string
  stderr: string
  cancelled: boolean
  timedOut: boolean
}

/**
 * 跑 uv 子进程。
 *
 * <p><b>刻意不从 uv 输出里抽进度</b>：它的输出按 chunk 到达，一行常常被切成
 * `+ cpython-3.13.` / `17-windows-x86_64` / `-none` 三段，逐 chunk 透出会把 UI 文案碎成渣。
 * 而 uv 的进度条是 TUI（\r + ANSI），在管道里也不可靠。所以进度只用固定相位文案，
 * uv 输出仅用于失败时取原因。</p>
 */
function runUv(
  uv: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined
): Promise<UvRunResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let cancelled = false
    let timedOut = false

    const child = spawn(uv, args, { env, windowsHide: true })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, INSTALL_TIMEOUT_MS)

    const onAbort = (): void => {
      cancelled = true
      child.kill('SIGKILL')
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (b: Buffer) => {
      stdout += b.toString('utf8')
    })
    child.stderr?.on('data', (b: Buffer) => {
      stderr += b.toString('utf8')
    })

    child.on('error', (err) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      stderr += `\n${err.message}`
      resolve({ code: -1, stdout, stderr, cancelled, timedOut })
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, cancelled, timedOut })
    })
  })
}

/** 冒烟测试：不仅要能启动，还要确认 stdlib 的关键模块在（ssl 缺失会让 pip/https 全废）。 */
function smokeTest(pythonExe: string): Promise<{ ok: boolean; version: string; detail: string }> {
  return new Promise((resolve) => {
    if (!existsSync(pythonExe)) {
      resolve({ ok: false, version: '', detail: '可执行文件不存在' })
      return
    }
    const child = spawn(
      pythonExe,
      ['-c', 'import sys,ssl,sqlite3;print(sys.version.split()[0])'],
      { windowsHide: true }
    )
    let out = ''
    let err = ''
    child.stdout?.on('data', (b: Buffer) => {
      out += b.toString('utf8')
    })
    child.stderr?.on('data', (b: Buffer) => {
      err += b.toString('utf8')
    })
    child.on('error', (e) => resolve({ ok: false, version: '', detail: e.message }))
    child.on('close', (code) => {
      const version = out.trim()
      resolve(
        code === 0 && version
          ? { ok: true, version, detail: '' }
          : { ok: false, version: '', detail: firstMeaningfulLine(err) || `退出码 ${code}` }
      )
    })
  })
}

function listVersionDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== '.temp')
      .map((d) => d.name)
  } catch {
    return []
  }
}

/**
 * 选真正可用的安装目录。
 *
 * <p>uv 会同时留一个 `cpython-3.13-windows-x86_64-none`（次版本别名，Windows 上是 JUNCTION）
 * 和 `cpython-3.13.17-windows-x86_64-none`（真实目录）。我们只要后者：
 * 别名目录在跨机器复制/压缩时会失效，写进 `current` 迟早出问题。</p>
 */
function pickInstalledDir(candidates: string[], baseDir: string): string | null {
  const real = candidates
    .filter((n) => /^cpython-\d+\.\d+\.\d+-/.test(n))
    .filter((n) => existsSync(join(baseDir, n, exeName('python'))))
  if (real.length === 0) return null
  real.sort((a, b) => mtime(join(baseDir, b)) - mtime(join(baseDir, a)))
  return real[0]
}

function mtime(p: string): number {
  try {
    return statSync(p).mtimeMs
  } catch {
    return 0
  }
}

/** 失败回滚：只删本次新建的目录，不碰用户已有的版本。 */
function cleanupCreated(dir: string, before: Set<string>): void {
  for (const name of listVersionDirs(dir)) {
    if (before.has(name)) continue
    try {
      rmSync(join(dir, name), { recursive: true, force: true })
    } catch {
      /* 删不掉就留着，下次安装会覆盖 */
    }
  }
}

function freeBytes(dir: string): number | null {
  try {
    const s = statfsSync(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    // 目录还不存在或平台不支持：跳过空间检查，不要因检查失败而阻止安装。
    return null
  }
}

/** 从 uv 输出里挑一行有信息量的（跳过空行、进度条残片、提示符）。 */
function firstMeaningfulLine(text: string): string {
  const lines = text
    .split(/\r?\n|\r/)
    .map((l) => l.replace(/[\u0000-\u001f]/g, '').trim())
    .filter((l) => l.length > 0 && !/^[\s\-=_.·▰▱█]+$/.test(l))
  return lines[0] ?? ''
}

function exeName(base: string): string {
  return process.platform === 'win32' ? `${base}.exe` : base
}
