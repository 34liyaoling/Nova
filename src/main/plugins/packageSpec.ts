/**
 * `.nova-plugin/plugin.json` 包规范（纯函数校验，不依赖 Electron / 文件系统）。
 *
 * <p>一个「包」= 可同时携带技能、MCP server 与按平台二进制的最小分发单元
 * （对齐 Trae / Kiro 的包级安装单元，目录名换成 Nova 品牌）。本期不自研包内容，
 * 该规范只用于<b>校验第三方包</b>与后续索引（Q4）。</p>
 */
import { isAbsolute } from 'node:path'

export const PACKAGE_SCHEMA_VERSION = 1

/** 包 id：小写字母/数字 + `._-` 分隔，≤64（与 pluginId 字符集一致）。 */
export const PACKAGE_ID_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/
/** 包名/技能名：小写字母/数字/连字符，≤64。 */
export const PACKAGE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
/** 版本：`1.2.3` 或带预发布/构建后缀。 */
export const PACKAGE_VERSION_RE = /^[0-9]+(?:\.[0-9]+){2}(?:[-+][0-9A-Za-z.-]+)?$/
export const SHA256_RE = /^[0-9a-fA-F]{64}$/
/** SPDX 标识的宽松校验：不追求穷举，只挡空值与明显乱写。 */
export const LICENSE_RE = /^[A-Za-z0-9-.+() ]{2,64}$/

export const BINARY_PLATFORMS = ['win32', 'darwin', 'linux'] as const
export const BINARY_ARCHES = ['x64', 'arm64'] as const

export type BinaryPlatform = (typeof BINARY_PLATFORMS)[number]
export type BinaryArch = (typeof BINARY_ARCHES)[number]

export interface PackageBinary {
  platform: BinaryPlatform
  arch: BinaryArch
  /** 首选下载地址（必须是 https）。 */
  url: string
  /** 备用镜像（同一份字节，sha256 相同；逐源回退）。 */
  mirrors?: string[]
  sha256: string
  /** 字节数（可选，给出时用于下载前预检）。 */
  size?: number
  /** 包内落点（相对路径，仅指针；真实字节进 cache/bin，见 P5）。 */
  dest: string
}

export interface PackageSkillRef {
  /** 技能名（目录名，与 SKILL.md 内的 name 一致）。 */
  name: string
  /** 包内相对路径，如 `skills/alpha`。 */
  path: string
}

export interface PackageMcpRef {
  /** server 名（符合 PACKAGE_NAME_RE）。 */
  name: string
  /** 包内相对路径，指向该 server 的配置 JSON（缺省时读包根 `mcp.json`）。 */
  path?: string
}

/** i18n 字段：字符串或 `{ "zh-CN": "...", "en": "..." }`。 */
export type I18nText = string | Record<string, string>

export interface PackageInterface {
  displayName?: I18nText
  description?: I18nText
  /** 包内相对路径的图标。 */
  icon?: string
  /** 包内相对路径的截图（最多 6 张）。 */
  screenshots?: string[]
  categories?: string[]
  /** 能力标签（展示用，不参与权限判定），最多 12 个。 */
  capabilities?: string[]
  /** 隐私说明（采集了什么、回传到哪里），最多 4 条。 */
  privacy?: I18nText[]
}

export interface NovaPackageManifest {
  schemaVersion: number
  id: string
  name: string
  /** 发布者/组织标识，展示来源用。 */
  publisher: string
  /** 维护方展示名（可缺省，缺省展示 publisher）。 */
  author?: string
  version: string
  /** SPDX 许可证标识，必填。 */
  license: string
  description?: I18nText
  /** 检索关键词（最多 8 个）。 */
  keywords?: string[]
  interface?: PackageInterface
  skills?: PackageSkillRef[]
  mcp?: PackageMcpRef[]
  binaries?: PackageBinary[]
}

export interface ValidationIssue {
  field: string
  message: string
}

export interface ValidationResult {
  ok: boolean
  issues: ValidationIssue[]
}

/** 包内相对路径：非空、不以分隔符/盘符开头、不含 `..`。 */
export function isSafePackagePath(path: unknown): path is string {
  if (typeof path !== 'string' || !path.trim()) return false
  if (isAbsolute(path)) return false
  if (path.startsWith('/') || path.startsWith('\\') || path.startsWith('~')) return false
  return path.split(/[/\\]/).every((seg) => seg !== '..' && seg !== '')
}

function isI18n(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (!value || typeof value !== 'object') return false
  const entries = Object.entries(value as Record<string, unknown>)
  return (
    entries.length > 0 &&
    entries.every(([k, v]) => k && typeof v === 'string' && (v as string).trim().length > 0)
  )
}

/** 校验一份 `.nova-plugin/plugin.json` 的内容（不检查文件是否真实存在）。 */
export function validatePackageManifest(raw: unknown): ValidationResult {
  const issues: ValidationIssue[] = []
  const push = (field: string, message: string): void => {
    issues.push({ field, message })
  }

  if (!raw || typeof raw !== 'object') {
    return { ok: false, issues: [{ field: '(root)', message: '清单必须是 JSON 对象' }] }
  }
  const m = raw as Partial<NovaPackageManifest>

  if (m.schemaVersion !== PACKAGE_SCHEMA_VERSION) {
    push('schemaVersion', `必须为 ${PACKAGE_SCHEMA_VERSION}`)
  }
  if (typeof m.id !== 'string' || !PACKAGE_ID_RE.test(m.id) || m.id.length > 64) {
    push('id', '小写字母/数字 + . _ - 分隔，≤64')
  }
  if (typeof m.name !== 'string' || !PACKAGE_NAME_RE.test(m.name)) {
    push('name', '小写字母/数字/连字符，≤64')
  }
  if (typeof m.publisher !== 'string' || !m.publisher.trim()) {
    push('publisher', '必填：发布者/组织标识')
  }
  if (typeof m.version !== 'string' || !PACKAGE_VERSION_RE.test(m.version)) {
    push('version', '必须是 1.2.3 形式的版本号')
  }
  if (typeof m.license !== 'string' || !LICENSE_RE.test(m.license)) {
    push('license', '必填：SPDX 许可证标识（如 MIT / Apache-2.0）')
  }
  if (m.description !== undefined && !isI18n(m.description)) {
    push('description', '必须是字符串或非空 i18n 对象')
  }
  if (m.author !== undefined && (typeof m.author !== 'string' || m.author.length > 64)) {
    push('author', '给出时必须是 ≤64 的字符串')
  }
  if (m.keywords !== undefined) {
    if (!Array.isArray(m.keywords) || m.keywords.length === 0 || m.keywords.length > 8) {
      push('keywords', '给出时必须是 1–8 个关键词')
    } else {
      m.keywords.forEach((k, i) => {
        if (typeof k !== 'string' || !k.trim() || k.length > 32) {
          push(`keywords[${i}]`, '必须是非空且 ≤32 的字符串')
        }
      })
    }
  }

  if (m.skills !== undefined) {
    if (!Array.isArray(m.skills) || m.skills.length === 0) {
      push('skills', '必须是数组，且至少包含 1 个技能')
    } else {
      m.skills.forEach((skill, i) => {
        const at = `skills[${i}]`
        if (!skill || typeof skill !== 'object') {
          push(at, '必须是 { name, path } 对象')
          return
        }
        if (typeof skill.name !== 'string' || !PACKAGE_NAME_RE.test(skill.name)) {
          push(`${at}.name`, '技能名非法')
        }
        if (!isSafePackagePath(skill.path)) push(`${at}.path`, '包内相对路径非法（不允许 .. 或绝对路径）')
      })
    }
  }

  if (m.mcp !== undefined) {
    if (!Array.isArray(m.mcp) || m.mcp.length === 0) {
      push('mcp', '必须是数组，且至少包含 1 个 server')
    } else {
      m.mcp.forEach((server, i) => {
        const at = `mcp[${i}]`
        if (!server || typeof server !== 'object') {
          push(at, '必须是 { name, path? } 对象')
          return
        }
        if (typeof server.name !== 'string' || !PACKAGE_NAME_RE.test(server.name)) {
          push(`${at}.name`, 'server 名非法')
        }
        if (server.path !== undefined && !isSafePackagePath(server.path)) {
          push(`${at}.path`, '包内相对路径非法（不允许 .. 或绝对路径）')
        }
      })
    }
  }

  if (m.binaries !== undefined) {
    if (!Array.isArray(m.binaries)) {
      push('binaries', '必须是数组')
    } else {
      const seen = new Set<string>()
      m.binaries.forEach((bin, i) => {
        const at = `binaries[${i}]`
        if (!bin || typeof bin !== 'object') {
          push(at, '必须是二进制描述对象')
          return
        }
        if (!BINARY_PLATFORMS.includes(bin.platform)) {
          push(`${at}.platform`, `必须是 ${BINARY_PLATFORMS.join(' / ')}`)
        }
        if (!BINARY_ARCHES.includes(bin.arch)) {
          push(`${at}.arch`, `必须是 ${BINARY_ARCHES.join(' / ')}`)
        }
        const key = `${String(bin.platform)}/${String(bin.arch)}/${String(bin.dest)}`
        if (seen.has(key)) push(at, `重复的 platform/arch/dest：${key}`)
        seen.add(key)
        try {
          if (typeof bin.url !== 'string' || new URL(bin.url).protocol !== 'https:') {
            push(`${at}.url`, '必须是 https 地址')
          }
        } catch {
          push(`${at}.url`, '不是合法的 URL')
        }
        if (bin.mirrors !== undefined) {
          if (!Array.isArray(bin.mirrors) || bin.mirrors.length === 0) {
            push(`${at}.mirrors`, '给出时必须是非空数组')
          } else {
            bin.mirrors.forEach((mirror: unknown, m: number) => {
              try {
                if (typeof mirror !== 'string' || new URL(mirror).protocol !== 'https:') {
                  push(`${at}.mirrors[${m}]`, '必须是 https 地址')
                }
              } catch {
                push(`${at}.mirrors[${m}]`, '不是合法的 URL')
              }
            })
          }
        }
        if (typeof bin.sha256 !== 'string' || !SHA256_RE.test(bin.sha256)) {
          push(`${at}.sha256`, '必须是 64 位十六进制')
        }
        if (bin.size !== undefined && (typeof bin.size !== 'number' || bin.size <= 0)) {
          push(`${at}.size`, '给出时必须是正整数（字节）')
        }
        if (!isSafePackagePath(bin.dest)) {
          push(`${at}.dest`, '包内相对路径非法（不允许 .. 或绝对路径）')
        }
      })
    }
  }

  if (m.interface !== undefined) {
    const ui = m.interface
    if (!ui || typeof ui !== 'object') {
      push('interface', '必须是对象')
    } else {
      if (ui.displayName !== undefined && !isI18n(ui.displayName)) {
        push('interface.displayName', '必须是字符串或非空 i18n 对象')
      }
      if (ui.icon !== undefined && !isSafePackagePath(ui.icon)) {
        push('interface.icon', '包内相对路径非法')
      }
      if (ui.screenshots !== undefined) {
        if (!Array.isArray(ui.screenshots) || ui.screenshots.length === 0 || ui.screenshots.length > 6) {
          push('interface.screenshots', '必须是 1–6 张包内相对路径')
        } else {
          ui.screenshots.forEach((s, i) => {
            if (!isSafePackagePath(s)) push(`interface.screenshots[${i}]`, '包内相对路径非法')
          })
        }
      }
      for (const key of ['categories', 'capabilities'] as const) {
        const list = ui[key]
        if (list === undefined) continue
        if (!Array.isArray(list) || list.length === 0) {
          push(`interface.${key}`, '必须是非空字符串数组')
          continue
        }
        const limit = key === 'categories' ? 4 : 12
        if (list.length > limit) push(`interface.${key}`, `最多 ${limit} 个`)
        list.forEach((item, i) => {
          if (typeof item !== 'string' || !item.trim()) push(`interface.${key}[${i}]`, '必须是非空字符串')
        })
      }
      if (ui.privacy !== undefined) {
        if (!Array.isArray(ui.privacy) || ui.privacy.length === 0 || ui.privacy.length > 4) {
          push('interface.privacy', '给出时必须是 1–4 条隐私说明')
        } else {
          ui.privacy.forEach((item, i) => {
            if (!isI18n(item)) push(`interface.privacy[${i}]`, '必须是字符串或非空 i18n 对象')
          })
        }
      }
    }
  }

  if (!m.skills && !m.mcp) {
    push('skills|mcp', '至少要声明一种能力（skills 或 mcp）')
  }

  return { ok: issues.length === 0, issues }
}

/** 校验一组包（索引或市场批量）：除单包校验外，id 必须唯一。 */
export function validatePackageSet(
  packages: Array<{ file?: string; manifest: unknown }>
): Array<{ file?: string; issues: ValidationIssue[] }> {
  const idCount = new Map<string, number>()
  for (const pkg of packages) {
    const id = (pkg.manifest as Partial<NovaPackageManifest> | null)?.id
    if (typeof id === 'string' && id) idCount.set(id, (idCount.get(id) ?? 0) + 1)
  }
  return packages.map((pkg) => {
    const issues = validatePackageManifest(pkg.manifest).issues
    const id = (pkg.manifest as Partial<NovaPackageManifest> | null)?.id
    if (typeof id === 'string' && (idCount.get(id) ?? 0) > 1) {
      issues.push({ field: 'id', message: `id 重复：${id}` })
    }
    return { file: pkg.file, issues }
  })
}
