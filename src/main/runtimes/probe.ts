/**
 * 本机运行时探测。
 *
 * <p><b>核心约束：不 spawn 任何进程。</b>版本信息全部从文件系统/注册表可读的元数据来：</p>
 *
 * <table>
 *   <tr><td>Nova 私有 Python</td><td>目录名即版本（cpython-3.13.12-windows-x86_64-none）</td></tr>
 *   <tr><td>Nova 私有 Node</td><td>current 指针 + 目录名</td></tr>
 *   <tr><td>Electron Node</td><td>process.versions.node</td></tr>
 *   <tr><td>系统 Java</td><td>JAVA_HOME/release 里的 JAVA_VERSION="17.0.9"</td></tr>
 *   <tr><td>系统 Python</td><td>安装路径里的 Python312 段</td></tr>
 * </table>
 *
 * <p>为什么坚持不 spawn：执行 `python --version` 在冷盘 + Defender 扫描下常常超过 300ms，
 * 而首条消息恰恰最需要环境信息。纯 fs 探测 5–15ms，既不需要超时也不需要异步降级分支。</p>
 *
 * <p><b>必须排除的假阳性</b>：`%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe` 是 0 字节的
 * 商店别名，一执行就弹微软商店。不排除会出现"探测说有小 Python、实际执行弹商店、模型收到空输出后瞎猜"。</p>
 */
import { existsSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import os from 'os'
import { currentVersion, versionsDir } from './layout'
import { customExecutable, type ConfigurableRuntime } from './prefs'
import type { ProbeResult, RuntimeInfo } from '../../shared/types'

// 类型定义放 shared：IPC 边界两侧共用同一份契约，避免渲染层与主进程各写一遍而漂移。
export type { ProbeResult, RuntimeInfo, RuntimeStatus } from '../../shared/types'

const PROBE_TTL_MS = 5 * 60 * 1000
let cached: ProbeResult | null = null

/** 读缓存（过期返回 null）。命令因 ENOENT 失败时应调 invalidateProbe 再重探。 */
export function getCachedProbe(): ProbeResult | null {
  if (!cached) return null
  if (Date.now() - cached.probedAt > PROBE_TTL_MS) return null
  return cached
}

/** 强制失效：安装/卸载运行时、命令报"找不到"时调用。 */
export function invalidateProbe(): void {
  cached = null
}

/**
 * 探测全部运行时。
 *
 * <p>同步 + 纯 fs：调用方（IPC、sendMessage 前置）不需要 await，也不会因为超时降级。</p>
 */
export function probeAll(): ProbeResult {
  const hit = getCachedProbe()
  if (hit) return hit

  const result: ProbeResult = {
    os: readOs(),
    shell: readShell(),
    runtimes: {
      python: probePython(),
      node: probeNode(),
      java: probeJava(),
      git: probeGit()
    },
    probedAt: Date.now()
  }
  cached = result
  return result
}

// ---------------------------------------------------------------------------
// OS / Shell
// ---------------------------------------------------------------------------

function readOs(): ProbeResult['os'] {
  const release = os.release()
  const platform = process.platform
  let label = `${platform} ${release}`
  if (platform === 'win32') {
    // Windows 11 的 build 号从 22000 起；Win10 是 1904x/19045。
    const build = Number(release.split('.')[2] ?? 0)
    label = `Windows ${build >= 22000 ? 11 : 10} (${release})`
  } else if (platform === 'darwin') {
    label = `macOS (${release})`
  }
  return { platform, release, arch: process.arch, label }
}

function readShell(): ProbeResult['shell'] {
  if (process.platform !== 'win32') {
    return { default: process.env.SHELL ?? 'sh', powershell: null }
  }
  // 不 spawn 查版本：Win10/11 只要 powershell.exe 存在，就一定是 5.1。
  const psh = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  return { default: 'cmd.exe', powershell: existsSync(psh) ? '5.1' : null }
}

// ---------------------------------------------------------------------------
// 各运行时
// ---------------------------------------------------------------------------


/**
 * 用户显式指定的运行时。
 *
 * <p>优先级最高（显式 > 自动）：否则用户在设置里选了路径，`python` 仍解析到系统那个，
 * 会认为"设置了没用"。只在文件存在时成立——路径失效自动回落，不会卡住整个探测。</p>
 */
function probeCustom(name: ConfigurableRuntime): RuntimeInfo | null {
  const exe = customExecutable(name)
  if (!exe) return null
  const version =
    name === 'java'
      ? readJavaRelease(join(exe, '..', '..', 'release'))
      : name === 'python'
        ? guessVersionFromPath(exe)
        : null
  return {
    status: 'custom',
    version,
    path: toPosix(exe),
    source: 'user',
    note: '用户指定'
  }
}

function probePython(): RuntimeInfo {
  const pinned = probeCustom('python')
  if (pinned) return pinned
  // 顺序按 **D2（系统优先）**：先用用户自己的环境，缺失才回退 Nova 私有版。
  // 反过来会覆盖用户精心配好的 conda / 内网源环境，跑出的结果和他自己跑的不一致。
  const found = findInPath(['python.exe', 'python3.exe', 'python', 'python3'])
  const managedNote = describeManagedPresence('python')

  if (found) {
    return {
      status: 'system',
      version: guessVersionFromPath(found),
      path: toPosix(found),
      source: 'system',
      note: managedNote ?? '版本由安装路径推断，未执行验证'
    }
  }

  const guessed = findPythonInCommonDirs()
  if (guessed) {
    return {
      status: 'system',
      version: guessVersionFromPath(guessed),
      path: toPosix(guessed),
      source: 'system',
      note: managedNote ?? '不在 PATH，版本由安装路径推断'
    }
  }

  // 系统没有，才看私有版
  const ver = currentVersion('python')
  if (ver) {
    const exe = join(versionsDir('python'), ver, exeName('python'))
    if (isUsableFile(exe)) {
      const m = /^cpython-(\d+\.\d+\.\d+)/.exec(ver)
      return {
        status: 'managed',
        version: m ? m[1] : null,
        path: toPosix(exe),
        source: 'nova'
      }
    }
    // current 指向残缺目录：报 broken 而不是 missing，否则用户会反复"重装也没用"。
    if (existsSync(join(versionsDir('python'), ver))) {
      return { status: 'broken', version: null, path: null, source: 'nova', note: '目录不完整' }
    }
  }

  return { status: 'missing', version: null, path: null, source: null }
}

/**
 * 私有版是否也已安装——用于在"正在用系统版"时补一句说明。
 *
 * <p>不加这句的话，用户在设置里看到"系统自带"，但磁盘上明明有个 Nova 私有版，
 * 会以为装坏了或者装了两份。把"装了但没在用"讲明白，比隐藏它更好。</p>
 */
function describeManagedPresence(name: 'python'): string | null {
  const ver = currentVersion(name)
  if (!ver) return null
  const exe = join(versionsDir(name), ver, exeName(name))
  if (!isUsableFile(exe)) return null
  const m = /^cpython-(\d+\.\d+\.\d+)/.exec(ver)
  return `当前使用系统版；Nova 私有版 ${m ? m[1] : ''} 已安装但未启用`.trim()
}

function probeNode(): RuntimeInfo {
  const pinned = probeCustom('node')
  if (pinned) return pinned
  // 顺序：系统 node（通常带 npm）> Nova 私有 > Electron 内置。
  // Electron 内置只能跑单文件脚本、没有 npm，是**兜底**而非常选——
  // 用户机器上有真 node 时，用它才不至于让模型写不出 npm 命令。
  const found = findInPath(['node.exe', 'node'])
  if (found) {
    return { status: 'system', version: null, path: toPosix(found), source: 'system', note: '版本未探测' }
  }

  const ver = currentVersion('node')
  if (ver) {
    const exe = join(versionsDir('node'), ver, exeName('node'))
    if (isUsableFile(exe)) {
      return { status: 'managed', version: ver, path: toPosix(exe), source: 'nova' }
    }
  }

  const electronNode = process.versions.node
  if (electronNode) {
    return {
      status: 'electron',
      version: electronNode,
      path: null,
      source: 'electron',
      note: '仅可执行单文件 JS，无 npm/npx'
    }
  }

  return { status: 'missing', version: null, path: null, source: null }
}

function probeJava(): RuntimeInfo {
  const pinned = probeCustom('java')
  if (pinned) return pinned
  const home = process.env.JAVA_HOME
  if (home) {
    const v = readJavaRelease(join(home, 'release'))
    const exe = join(home, 'bin', exeName('java'))
    if (isUsableFile(exe)) {
      return { status: 'system', version: v, path: toPosix(exe), source: 'system' }
    }
  }
  const found = findInPath(['java.exe', 'java'])
  if (found) {
    // 从 java.exe 往上一级找 release 文件，能拿到准确版本，不用执行。
    const v = readJavaRelease(join(found, '..', '..', 'release')) ?? readJavaRelease(join(found, '..', 'release'))
    return { status: 'system', version: v, path: toPosix(found), source: 'system' }
  }
  return { status: 'missing', version: null, path: null, source: null }
}

function probeGit(): RuntimeInfo {
  const pinned = probeCustom('git')
  if (pinned) return pinned
  // 同样系统优先（D2）：用户自己装的 git 往往配好了凭据、SSH、换行策略。
  const found = findInPath(['git.exe', 'git'])
  if (found) {
    return {
      status: 'system',
      version: null,
      path: toPosix(found),
      source: 'system',
      note: '版本未探测'
    }
  }

  const ver = currentVersion('git')
  if (ver) {
    const exe = join(versionsDir('git'), ver, exeName('git'))
    if (isUsableFile(exe)) {
      return { status: 'managed', version: ver, path: toPosix(exe), source: 'nova' }
    }
  }

  return { status: 'missing', version: null, path: null, source: null }
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function exeName(base: 'python' | 'node' | 'java' | 'git'): string {
  return process.platform === 'win32' ? `${base}.exe` : base
}

function toPosix(p: string): string {
  // 环境块里统一正斜杠：反斜杠在 markdown 里容易被当转义，且 Windows/Linux 混排时更难读。
  return process.platform === 'win32' ? p.replace(/\\/g, '/') : p
}

function pathDirs(): string[] {
  const raw = process.env.PATH ?? process.env.Path ?? ''
  const sepChar = process.platform === 'win32' ? ';' : ':'
  return raw
    .split(sepChar)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function isWindowsAppsDir(dir: string): boolean {
  return /[\\/]windowsapps([\\/]|$)/i.test(dir)
}

/** 文件存在且非空（排除 0 字节的商店执行别名）。 */
function isUsableFile(p: string): boolean {
  try {
    if (!existsSync(p)) return false
    return statSync(p).size > 0
  } catch {
    return false
  }
}

function findInPath(names: string[]): string | null {
  for (const dir of pathDirs()) {
    if (process.platform === 'win32' && isWindowsAppsDir(dir)) continue
    for (const n of names) {
      const p = join(dir, n)
      if (isUsableFile(p)) return p
    }
  }
  return null
}

/**
 * 从路径里猜 Python 版本。
 *
 * <p>两种常见布局：</p>
 * <ul>
 *   <li>`...\Python312\python.exe` → 3.12（官方安装器）</li>
 *   <li>`.../versions/3.13.12/python.exe` → 3.13（嵌入式/工具链布局）</li>
 * </ul>
 */
function guessVersionFromPath(p: string): string | null {
  const dir = /python(\d)(\d{1,2})/i.exec(p)
  if (dir) return `${dir[1]}.${dir[2]}`
  const semver = /(\d+)\.(\d+)\.\d+/.exec(p)
  if (semver) return `${semver[1]}.${semver[2]}`
  return null
}

function findPythonInCommonDirs(): string | null {
  if (process.platform !== 'win32') return null
  const roots = [
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Python'),
    process.env.ProgramFiles ?? 'C:\\Program Files',
    'C:\\'
  ]
  const name = 'python.exe'
  for (const root of roots) {
    for (const minor of [14, 13, 12, 11, 10, 9]) {
      const p = join(root, `Python3${minor}`, name)
      if (isUsableFile(p)) return p
    }
  }
  return null
}

/** 读 JDK 的 `release` 文件拿版本（`JAVA_VERSION="17.0.9"`），无需执行 java -version。 */
function readJavaRelease(releasePath: string): string | null {
  try {
    if (!existsSync(releasePath)) return null
    const text = readFileSync(releasePath, 'utf8')
    const m = /JAVA_VERSION="([^"]+)"/.exec(text)
    return m ? m[1] : null
  } catch {
    return null
  }
}
