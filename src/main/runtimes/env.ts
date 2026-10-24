/**
 * 命令执行环境的构建。
 *
 * <p>唯一职责：给 `execWithTimeout` 提供一个"会在 PATH 里找到 Nova 私有运行时"的 env。
 * 只影响子进程，**永不改系统 PATH、永不写注册表**——卸载就是删目录，不留痕。</p>
 *
 * <p>三条硬规矩：</p>
 * <ol>
 *   <li><b>不改写命令</b>：不做 `python` → 绝对路径 的字符串替换。命令里可能有
 *       `&&`、管道、引号嵌套，正则替换必然漏；而且改写后用户看到的和实际执行的不一致，
 *       出问题无法复现。注入 PATH 能达到同样效果且完全透明。</li>
 *   <li><b>不设 PYTHONPATH</b>：一旦设置，用户项目里所有 python 进程都会被 Nova 的路径污染，
 *       这是最难排查的一类 bug。</li>
 *   <li><b>幂等</b>：先剥离本函数可能加过的前缀再拼接。虽然当前实现每次都从原始
 *       `process.env` 重新构建（不会累积），但嵌套进程/重试路径下仍可能带上旧前缀，
 *       Windows 的 PATH 上限是 32767 字符，撞到就是 `spawn E2BIG`。</li>
 * </ol>
 */
import { existsSync } from 'fs'
import { join } from 'path'
import { currentExecutable, runtimesRoot } from './layout'
import { probeAll } from './probe'
import { customExecutable } from './prefs'

const DELIM = process.platform === 'win32' ? ';' : ':'

/**
 * 构建子进程环境变量。
 *
 * @param base 基准环境（默认 `process.env`）。传入时不会被修改，返回的是新对象。
 */
export function buildCommandEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }

  const ownDirs = managedBinDirs()
  const pathKey = findPathKey(env)
  const currentPath = env[pathKey] ?? ''

  const cleaned = stripOwnPrefix(currentPath, ownDirs)
  env[pathKey] = ownDirs.length > 0 ? [ownDirs.join(DELIM), cleaned].filter(Boolean).join(DELIM) : cleaned

  // uv 的安装目录与缓存目录都指向 Nova 私有目录，这样模型自己调用 uv 时也不会写进
  // %LOCALAPPDATA%\uv 或污染用户环境。
  env.UV_PYTHON_INSTALL_DIR = join(runtimesRoot(), 'python', 'versions')
  env.UV_CACHE_DIR = join(runtimesRoot(), 'packages')

  // 镜像（UV_PYTHON_INSTALL_MIRROR / UV_DEFAULT_INDEX）在 P1 随 uv 一起启用：
  // 现在还没有可用的镜像站，提前写死会指向一个不存在的域名，反而让 uv 报错。

  // 保留既有行为：让 Python 类命令按 UTF-8 输出（中文 Windows 下避免乱码）。
  env.PYTHONIOENCODING = env.PYTHONIOENCODING ?? 'utf-8'

  // 剥离继承来的 PYTHONPATH：它一定是**别的工具链**留下的（IDE、其他 AI 客户端、
  // conda 激活脚本），把它们的目录塞进用户项目的 sys.path 会静默改变 import 结果；
  // 更危险的是有些工具会在 PYTHONPATH 里放 sitecustomize.py 做全局钩子
  //（本机实测：另一个 AI 客户端的 shim 就这样劫持 os.remove），继承进来等于让
  // 用户的 python 跑在别人的钩子上。需要的人可以在命令里显式设置。
  delete env.PYTHONPATH

  return env
}

/**
 * Nova 私有运行时里需要进 PATH 的目录（按优先级）。
 *
 * <p>只放"已安装且入口存在"的目录——把一个不存在的目录塞进 PATH 不会有报错，
 * 但会让后续排查误以为装了。</p>
 */
export function managedBinDirs(): string[] {
  // 关键：**只有探测判定"当前在用私有版"时**才把它前置进 PATH。
  //
  // 早先是无条件前置，效果等于"私有优先"，与 D2（系统优先）相反：
  // 用户明明装了 conda / 公司内网源，命令却解析到 Nova 私有解释器，
  // 跑出来的结果和他自己在终端里跑的都不一样——这是最难解释的一类故障。
  const probe = probeAll()
  const pick = (name: 'python' | 'node' | 'git'): string | null => {
    if (probe.runtimes[name].status !== 'managed') return null
    const exe = currentExecutable(name, exeName(name))
    return exe ? join(exe, '..') : null
  }

  // 用户显式指定的也前置：否则 `python` 仍会解析到系统那个，
  // 用户会认为"设置了没用"。custom 优先于 managed。
  const customDirs = (['python', 'node'] as const)
    .map((n) => customExecutable(n))
    .filter((exe): exe is string => Boolean(exe))
    .map((exe) => join(exe, '..'))

  return [...customDirs, pick('python'), pick('node'), pick('git')]
    .filter((d): d is string => Boolean(d) && existsSync(d as string))
    .map((d) => d as string)
}

/**
 * 找到 env 里实际使用的 PATH 键名。
 *
 * <p>Windows 的环境变量名大小写不敏感，但 JS 对象不敏感不了：`Path` 与 `PATH` 同时存在时
 * 子进程拿到哪个取决于底层实现。这里沿用已存在的那个键名，避免出现两份 PATH。</p>
 */
function findPathKey(env: NodeJS.ProcessEnv): string {
  if (typeof env.PATH === 'string') return 'PATH'
  if (typeof env.Path === 'string') return 'Path'
  return 'PATH'
}

/** 从 PATH 串里剔除本函数加过的目录（按规范化后比较，Windows 忽略大小写）。 */
function stripOwnPrefix(pathValue: string, ownDirs: string[]): string {
  if (!pathValue || ownDirs.length === 0) return pathValue
  const own = new Set(ownDirs.map(normalize))
  return pathValue
    .split(DELIM)
    .filter((p) => p && !own.has(normalize(p)))
    .join(DELIM)
}

function normalize(p: string): string {
  // join 会统一分隔符并折叠 `..`；Windows 下再统一小写比较。
  const unified = join(p)
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

function exeName(base: 'python' | 'node' | 'git'): string {
  return process.platform === 'win32' ? `${base}.exe` : base
}
