/**
 * 包级安装：一个包内的 `skills/` 与 `mcp.json` 按组件分发。
 *
 * <p>本期不自研包（Q4），这里实现的是<b>安装第三方包</b>的能力：
 * 技能落到市场技能根（原子替换、失败回滚），MCP server 交给调用方的合并回调
 * （由 installer 写账号配置并 attach，避免本模块依赖 Electron）。</p>
 */
import { existsSync } from 'fs'
import { mkdir, readFile, readdir, rm, copyFile } from 'fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { swapDirectory } from './atomicSwap'
import {
  ensureBinary,
  selectBinaries,
  writeBinaryPointer,
  type BinaryDeps
} from './binaries'
import {
  PACKAGE_NAME_RE,
  validatePackageManifest,
  type NovaPackageManifest
} from './packageSpec'

export interface PackageInstallOptions {
  packageRoot: string
  manifest: NovaPackageManifest
  /** 账号 × 设备的市场技能根（`~/.nova/plugins/<uid>/<device>/skills`）。 */
  skillsDir?: string
  /** 把包内声明的 MCP server 合并进账号配置（并热重载）。 */
  mergeMcpServers: (servers: Record<string, unknown>) => Promise<void>
  /** 全局二进制缓存根（`~/.nova/cache/bin`）；给出才会按平台下载并写指针。 */
  binaryCacheDir?: string
  /** 覆盖平台判断（默认当前进程）。 */
  platform?: string
  arch?: string
  /** 测试注入：下载实现与时钟。 */
  binaryDeps?: BinaryDeps
}

export interface PackageInstallOutcome {
  ok: boolean
  skills: string[]
  mcpServers: string[]
  /** 本次按平台落地的二进制（dest 名称）。 */
  binaries: string[]
  error?: string
}

function ensureInside(root: string, rel: string): string {
  const abs = resolve(root, rel)
  const inside = relative(root, abs)
  if (inside === '' || inside === '.') return abs
  if (inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside)) {
    throw new Error(`包内路径越界：${rel}`)
  }
  return abs
}

async function copyTree(src: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true })
  for (const entry of await readdir(src, { withFileTypes: true })) {
    const from = join(src, entry.name)
    const to = join(dest, entry.name)
    if (entry.isDirectory()) {
      await copyTree(from, to)
    } else if (entry.isFile()) {
      await copyFile(from, to)
    }
    // 符号链接不复制：包不该依赖包外内容。
  }
}

function serverConfigsOf(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {}
  const maybe = raw as { servers?: unknown }
  if (maybe.servers && typeof maybe.servers === 'object') {
    return maybe.servers as Record<string, unknown>
  }
  return {}
}

/** 按包清单分发组件；返回实际落地的技能与 MCP server 名。 */
export async function installPackageComponents(
  opts: PackageInstallOptions
): Promise<PackageInstallOutcome> {
  const validated = validatePackageManifest(opts.manifest)
  if (!validated.ok) {
    const detail = validated.issues.map((i) => `${i.field}: ${i.message}`).join('; ')
    return { ok: false, skills: [], mcpServers: [], binaries: [], error: `包清单非法：${detail}` }
  }

  const installedSkills: string[] = []
  const installedMcp: string[] = []
  const installedBinaries: string[] = []

  try {
    for (const skill of opts.manifest.skills ?? []) {
      const src = ensureInside(opts.packageRoot, skill.path)
      if (!existsSync(join(src, 'SKILL.md'))) throw new Error(`技能缺少 SKILL.md：${skill.path}`)

      if (!opts.skillsDir) {
        // 包级布局（spec P3）：`skills/` 保持原位，由 P1 的扫描根（含包内 skills/）直接读。
        installedSkills.push(skill.name)
        continue
      }
      const target = ensureInside(opts.skillsDir, skill.name)
      const temp = join(opts.skillsDir, `.${skill.name}.pkg-${Date.now()}`)
      await rm(temp, { recursive: true, force: true })
      await copyTree(src, temp)
      await swapDirectory(temp, target)
      installedSkills.push(skill.name)
    }

    const servers: Record<string, unknown> = {}
    const rootMcpFile = join(opts.packageRoot, 'mcp.json')
    if (existsSync(rootMcpFile)) {
      const parsed = JSON.parse(await readFile(rootMcpFile, 'utf-8')) as unknown
      Object.assign(servers, serverConfigsOf(parsed))
    }
    for (const ref of opts.manifest.mcp ?? []) {
      if (ref.path) {
        const file = ensureInside(opts.packageRoot, ref.path)
        if (!existsSync(file)) throw new Error(`MCP 配置不存在：${ref.path}`)
        const parsed = JSON.parse(await readFile(file, 'utf-8')) as unknown
        const nested = serverConfigsOf(parsed)
        if (Object.keys(nested).length > 0) Object.assign(servers, nested)
        else servers[ref.name] = parsed
      } else if (!(ref.name in servers)) {
        throw new Error(`MCP server 缺少配置：${ref.name}`)
      }
    }
    for (const name of Object.keys(servers)) {
      if (!PACKAGE_NAME_RE.test(name)) throw new Error(`MCP server 名非法：${name}`)
    }
    if (opts.manifest.mcp) {
      for (const ref of opts.manifest.mcp) {
        if (!(ref.name in servers)) throw new Error(`清单声明的 MCP server 未提供：${ref.name}`)
      }
    }
    if (Object.keys(servers).length > 0) {
      await opts.mergeMcpServers(servers)
      installedMcp.push(...Object.keys(servers))
    }

    // 二进制：真实字节进全局缓存，包内只写指针（P5）。
    if (opts.binaryCacheDir) {
      const platform = opts.platform ?? process.platform
      const arch = opts.arch ?? process.arch
      for (const bin of selectBinaries(opts.manifest.binaries, platform, arch)) {
        const result = await ensureBinary(bin, opts.binaryCacheDir, opts.binaryDeps)
        if (!result.ok || !result.path) {
          throw new Error(`二进制不可用（${bin.dest}）：${result.error ?? '未知原因'}`)
        }
        await writeBinaryPointer(opts.packageRoot, bin, result.path)
        installedBinaries.push(bin.dest)
      }
    }

    return {
      ok: true,
      skills: installedSkills,
      mcpServers: installedMcp,
      binaries: installedBinaries
    }
  } catch (e) {
    return {
      ok: false,
      skills: installedSkills,
      mcpServers: installedMcp,
      binaries: installedBinaries,
      error: e instanceof Error ? e.message : String(e)
    }
  }
}
