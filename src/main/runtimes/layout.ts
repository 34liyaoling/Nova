/**
 * Nova 私有运行时目录布局。
 *
 * <p>目录规范（照抄 WorkBuddy 的三元组：`versions/<ver>` + `current` 文本指针 + 原子写）：</p>
 *
 * <pre>
 * runtimes/
 * ├── python/
 * │   ├── current                      ← 纯文本，内容形如 cpython-3.13.12-windows-x86_64-none
 * │   └── versions/<ver>/python.exe
 * ├── node/{current,versions/<ver>/}
 * ├── jre/{current,versions/<ver>/}
 * └── git/{current,versions/<ver>/}
 * </pre>
 *
 * <p><b>为什么不放 app.getPath('userData')</b>：Windows 上 userData 指向 Roaming AppData，
 * 会被漫游配置、企业备份、安全软件反复扫描。几十上百 MB 的不可再生缓存放 Roaming 是错的，
 * 所以优先用 LOCALAPPDATA（非漫游）。</p>
 *
 * <p>P0 只实现「读」所需的部分。安装/回滚用的 setCurrentVersion 与 withInstallLock 属于 P1，
 * 届时再加，避免现在留下没人调用的死代码。</p>
 */
import { app } from 'electron'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { customRootDir } from './prefs'

/** 支持的运行时名。与目录名一一对应。 */
export type RuntimeName = 'python' | 'node' | 'jre' | 'git'

let cachedRoot: string | null = null

/**
 * 运行时根目录（绝对路径）。
 *
 * <p>结果缓存：目录在进程生命周期内不会变，避免每次探测都拼路径。</p>
 */
export function runtimesRoot(): string {
  if (cachedRoot) return cachedRoot
  // 用户指定优先：设置页改过「存储位置」后，私有运行时从新根读/装。
  const custom = customRootDir()
  cachedRoot = custom ?? resolveRoot()
  return cachedRoot
}

/** 偏好变更后必须调它——根目录是缓存的，不清就会继续用旧路径。 */
export function invalidateRuntimesRoot(): void {
  cachedRoot = null
}

/** 平台默认根目录（不受用户偏好影响）。 */
export function defaultRuntimesRoot(): string {
  return resolveRoot()
}

function resolveRoot(): string {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA
    // LOCALAPPDATA 理论上一定有；极端情况下（精简系统 / 被清环境变量）回退 userData。
    if (local && local.trim()) return join(local, 'Nova', 'runtimes')
  } else if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Nova', 'runtimes')
  } else {
    const xdg = process.env.XDG_DATA_HOME
    return xdg && xdg.trim()
      ? join(xdg, 'Nova', 'runtimes')
      : join(homedir(), '.local', 'share', 'Nova', 'runtimes')
  }
  try {
    return join(app.getPath('userData'), 'runtimes')
  } catch {
    return join(homedir(), '.nova', 'runtimes')
  }
}

/** 某个运行时的根目录（如 `.../runtimes/python`）。 */
export function runtimeDir(name: RuntimeName): string {
  return join(runtimesRoot(), name)
}

/** 某个运行时的版本目录（如 `.../runtimes/python/versions`）。 */
export function versionsDir(name: RuntimeName): string {
  return join(runtimeDir(name), 'versions')
}

/**
 * 读 `current` 指针，返回当前版本目录名（如 `cpython-3.13.12-windows-x86_64-none`）。
 *
 * <p>不存在或为空返回 null —— 调用方据此判定"没装"。指针是唯一事实源，
 * 所有调用方都必须经它拼绝对路径，不允许写死版本号。</p>
 */
export function currentVersion(name: RuntimeName): string | null {
  try {
    const raw = readFileSync(join(runtimeDir(name), 'current'), 'utf8').trim()
    return raw.length > 0 ? raw : null
  } catch {
    return null
  }
}

/**
 * 当前版本对应的可执行文件绝对路径；未安装或文件缺失时返回 null。
 *
 * <p>`exeName` 由调用方给（python.exe / node.exe），因为不同运行时入口不同。</p>
 */
export function currentExecutable(name: RuntimeName, exeName: string): string | null {
  const ver = currentVersion(name)
  if (!ver) return null
  const p = join(versionsDir(name), ver, exeName)
  return existsSync(p) ? p : null
}

/**
 * 确保根目录存在（探测是只读的，不需要它；执行注入时也不需要）。
 * 仅给 P1 安装器与设置页「打开目录」用，这里保持轻量。
 */
export function ensureRuntimesRoot(): void {
  try {
    mkdirSync(runtimesRoot(), { recursive: true })
  } catch {
    /* 建不出来就算了，后续按需失败 */
  }
}

/**
 * 原子写 `current` 指针。
 *
 * <p>顺序是「写 tmp → 删旧 → rename」。Windows 上 `rename` 覆盖已存在的文件会失败，
 * 所以必须先删；中间那一瞬指针缺失是可接受的（探测会报 missing，不会指向残缺目录）。</p>
 *
 * <p><b>绝不直接覆盖 current</b>：一旦写入过程中被读到半截内容，拼出来的路径就是错的，
 * 表现为"明明装了却用不了"，用户侧无法自愈。</p>
 */
export function setCurrentVersion(name: RuntimeName, version: string): void {
  writeCurrentPointerAt(runtimeDir(name), version)
}

/**
 * 在指定运行时目录下原子写 `current`。
 *
 * <p>抽出来是为了让安装器在「自定义版本目录」时把指针写在同一层，
 * 而不是永远写进真实运行时目录——否则测试会把线上指针指到一个不存在的位置。</p>
 */
export function writeCurrentPointerAt(runtimeDirPath: string, version: string): void {
  const dir = runtimeDirPath
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'current')
  const tmp = `${target}.tmp`
  writeFileSync(tmp, version, 'utf8')
  if (existsSync(target)) rmSync(target, { force: true })
  renameSync(tmp, target)
}

/** 安装锁的等待结果。超时由调用方决定怎么报。 */
export type LockHandle = { release: () => void }

/**
 * 取安装锁（进程间互斥）。
 *
 * <p>为什么需要：用户可能同时开两个窗口、或双击两次"安装"，两个 uv 进程往同一个
 * `versions/` 里解压会互相踩。锁文件用 `wx` 独占创建，拿不到就轮询等待。</p>
 *
 * @param waitMs 最长等待时间；超过返回 null（调用方报 LOCK_TIMEOUT 或复用已有结果）
 * @param staleMs 锁文件超过这个年龄视为残留（进程被强杀会留下），可强夺
 */
export async function acquireInstallLock(
  name: RuntimeName,
  waitMs = 60_000,
  staleMs = 10 * 60_000
): Promise<LockHandle | null> {
  const lockPath = join(runtimesRoot(), '.locks', `${name}.lock`)
  mkdirSync(join(runtimesRoot(), '.locks'), { recursive: true })

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, 'wx')
      writeFileSync(fd, `${process.pid}@${new Date().toISOString()}`)
      closeSync(fd)
      return {
        release: () => {
          try {
            rmSync(lockPath, { force: true })
          } catch {
            /* 已在别处清理 */
          }
        }
      }
    } catch {
      // 已存在：先判断是不是残留
      try {
        const age = Date.now() - statSync(lockPath).mtimeMs
        if (age > staleMs) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        continue
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  return null
}
