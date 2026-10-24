/**
 * 运行时偏好（用户自定义）。
 *
 * <p>存两份信息：</p>
 * <ol>
 *   <li><b>每个运行时的可执行文件路径</b>：用户显式指定的解释器/工具，优先级最高。
 *       存<em>文件</em>而不是目录，是因为探测最终需要的就是 exe，存目录还要猜入口名
 *       （python.exe / python3 / node.exe），猜错就变成"设了不生效"。</li>
 *   <li><b>运行时根目录</b>：私有版装在哪、从哪读。默认 `%LOCALAPPDATA%\\Nova\\runtimes`。</li>
 * </ol>
 *
 * <p><b>为什么单独一个文件</b>：`sandbox-permission.json` 是权限域，改动它要走主进程原生
 * 确认流程；运行时偏好是普通设置，混在一起会让两套语义互相牵扯。文件都是原子的
 * 「写 tmp → 删旧 → rename」，不用流式写。</p>
 */
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

export type ConfigurableRuntime = 'python' | 'node' | 'java' | 'git'

export interface RuntimePrefs {
  /** 私有运行时根目录；null 表示用平台默认值。 */
  rootDir: string | null
  /** 显式指定的可执行文件绝对路径；null/缺省表示交给自动探测。 */
  overrides: Partial<Record<ConfigurableRuntime, string>>
}

const EMPTY: RuntimePrefs = { rootDir: null, overrides: {} }

let cached: RuntimePrefs | null = null

function prefsPath(): string {
  return join(app.getPath('userData'), 'runtime-prefs.json')
}

/** 读偏好（幂等缓存）。坏文件按空处理——偏好丢了只是回到自动探测，不该让应用起不来。 */
export function loadRuntimePrefs(): RuntimePrefs {
  if (cached) return cached
  try {
    if (!existsSync(prefsPath())) {
      cached = { ...EMPTY, overrides: {} }
      return cached
    }
    const raw = JSON.parse(readFileSync(prefsPath(), 'utf8')) as unknown
    cached = sanitize(raw)
  } catch {
    cached = { ...EMPTY, overrides: {} }
  }
  return cached
}

/** 取某个运行时的用户指定路径（已校验存在）；没有则 null。 */
export function customExecutable(name: ConfigurableRuntime): string | null {
  const p = loadRuntimePrefs().overrides[name]
  if (!p || typeof p !== 'string') return null
  return existsSync(p) ? p : null
}

/** 用户指定的私有根目录；null 表示用平台默认。 */
export function customRootDir(): string | null {
  const r = loadRuntimePrefs().rootDir
  return r && typeof r === 'string' && r.trim() ? r : null
}

/**
 * 更新偏好。
 *
 * <p>只接受"存在的文件/目录"：允许存一个不存在的路径，会让界面显示已设置、
 * 实际却回落到自动探测——那种"看起来生效了其实没有"最难排查。</p>
 */
export function updateRuntimePrefs(patch: {
  rootDir?: string | null
  overrides?: Partial<Record<ConfigurableRuntime, string | null>>
}): RuntimePrefs {
  const current = loadRuntimePrefs()
  const next: RuntimePrefs = {
    rootDir: current.rootDir,
    overrides: { ...current.overrides }
  }

  if (patch.rootDir !== undefined) {
    next.rootDir =
      patch.rootDir && patch.rootDir.trim() && existsSync(patch.rootDir) ? patch.rootDir : null
  }

  if (patch.overrides) {
    for (const [rawKey, rawVal] of Object.entries(patch.overrides)) {
      const key = rawKey as ConfigurableRuntime
      if (!isConfigurable(key)) continue
      if (rawVal === null || rawVal === undefined || !rawVal.trim()) {
        delete next.overrides[key]
        continue
      }
      // 目录/文件都收：用户可能拖进来的是安装目录，统一解析到入口文件。
      const resolved = resolveExecutable(key, rawVal)
      if (resolved) next.overrides[key] = resolved
    }
  }

  cached = next
  persist(next)
  return next
}

/** 把用户给的路径规整成可执行文件路径；解析不出来返回 null（视为"清除该设置"）。 */
function resolveExecutable(name: ConfigurableRuntime, raw: string): string | null {
  const p = raw.trim()
  if (!existsSync(p)) return null
  try {
    // 是文件：直接收（不强求 .exe 后缀，用户可能指向 python3 之类）
    if (!statSync(p).isDirectory()) return p
  } catch {
    return null
  }
  // 是目录：按各运行时的常见入口猜
  const candidates: Record<ConfigurableRuntime, string[]> = {
    python: ['python.exe', 'python3.exe', 'python'],
    node: ['node.exe', 'node'],
    java: ['bin/java.exe', 'bin/java', 'java.exe', 'java'],
    git: ['cmd/git.exe', 'bin/git.exe', 'git.exe', 'git']
  }
  for (const rel of candidates[name]) {
    const full = join(p, rel)
    if (existsSync(full)) return full
  }
  return null
}

function isConfigurable(v: string): v is ConfigurableRuntime {
  return v === 'python' || v === 'node' || v === 'java' || v === 'git'
}

function sanitize(raw: unknown): RuntimePrefs {
  const out: RuntimePrefs = { rootDir: null, overrides: {} }
  if (!raw || typeof raw !== 'object') return out
  const rec = raw as { rootDir?: unknown; overrides?: unknown }
  if (typeof rec.rootDir === 'string' && rec.rootDir.trim() && existsSync(rec.rootDir)) {
    out.rootDir = rec.rootDir
  }
  if (rec.overrides && typeof rec.overrides === 'object') {
    for (const [k, v] of Object.entries(rec.overrides as Record<string, unknown>)) {
      if (!isConfigurable(k) || typeof v !== 'string') continue
      if (existsSync(v)) out.overrides[k] = v
    }
  }
  return out
}

function persist(prefs: RuntimePrefs): void {
  try {
    const target = prefsPath()
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.tmp`
    writeFileSync(tmp, JSON.stringify(prefs, null, 2), 'utf8')
    if (existsSync(target)) rmSync(target, { force: true })
    renameSync(tmp, target)
  } catch {
    /* 写不进去就只在内存生效，下次启动回落默认 */
  }
}

/** 仅供测试/诊断。 */
export function __resetRuntimePrefsForTests(): void {
  cached = null
}
