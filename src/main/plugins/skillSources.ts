/**
 * 技能来源枚举（纯文件系统，不依赖 Electron，便于单测）。
 *
 * <p>加载优先级（Q5）：**项目级 > 市场安装 > 全局手工**。
 * 同名技能后者被前者覆盖，因此这里按「优先级从低到高」返回，去重时后写覆盖。</p>
 *
 * <p>市场安装的技能有两种布局：</p>
 * <ul>
 *   <li>平铺（现有单能力安装）：`<pluginRoot>/skills/<name>/SKILL.md`</li>
 *   <li>包级（P3 包规范）：`<pluginRoot>/<publisher>/<name>/<version>/skills/<name>/SKILL.md`</li>
 * </ul>
 */
import { readdirSync, statSync } from 'fs'
import { join } from 'path'

export interface SkillRootSpec {
  scope: 'global' | 'local'
  dir: string
}

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => join(dir, e.name))
  } catch {
    return []
  }
}

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * 枚举某个插件根下的全部技能目录。
 *
 * <p>只做目录存在性判断，不解析 SKILL.md —— 解析与过滤由调用方负责。</p>
 */
export function listPluginSkillRoots(pluginRoot: string): string[] {
  const out: string[] = []
  const flat = join(pluginRoot, 'skills')
  if (isDir(flat)) out.push(flat)

  // 包级布局：publisher/name/version/skills（三层，避免无限下钻）。
  for (const publisher of subdirs(pluginRoot)) {
    for (const name of subdirs(publisher)) {
      for (const version of subdirs(name)) {
        const skills = join(version, 'skills')
        if (isDir(skills)) out.push(skills)
      }
    }
  }
  return out
}

export interface SkillSourceInput {
  /** 全局手工技能根：`~/.nova/skills`。 */
  globalRoot: string
  /** 迁移前的市场技能根（低优先级，只读兼容）。 */
  legacyPluginRoots?: string[]
  /** 当前市场技能根（新布局）。 */
  pluginRoots?: string[]
  /** 项目级技能根：`<项目根>/.nova/skills`。 */
  projectRoot?: string | null
}

/** 按优先级从低到高排列技能根：全局 → 旧市场 → 新市场 → 项目。 */
export function buildSkillRoots(input: SkillSourceInput): SkillRootSpec[] {
  const roots: SkillRootSpec[] = [{ scope: 'global', dir: input.globalRoot }]
  for (const dir of input.legacyPluginRoots ?? []) roots.push({ scope: 'global', dir })
  for (const dir of input.pluginRoots ?? []) roots.push({ scope: 'global', dir })
  if (input.projectRoot && input.projectRoot.trim()) {
    roots.push({ scope: 'local', dir: input.projectRoot.trim() })
  }
  return roots
}

/** 同名去重：按输入顺序覆盖（后写者优先级更高）。 */
export function dedupeByPriority<T extends { name: string }>(items: T[]): T[] {
  const byName = new Map<string, T>()
  for (const item of items) byName.set(item.name, item)
  return Array.from(byName.values())
}
