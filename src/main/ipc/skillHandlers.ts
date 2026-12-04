import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { ipcMain } from 'electron'
import { homedir } from 'os'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { getDeviceId } from '../deviceId'
import { legacyPluginRoot, pluginRoot } from '../paths/novaPaths'
import type { TenantContext } from '../paths/novaPathRules'
import { buildSkillRoots, dedupeByPriority, listPluginSkillRoots } from '../plugins/skillSources'
import type {
  SkillInfo,
  SkillOpResult,
  SkillScope,
  ToolExecutionResult,
} from '../../shared/types'
import { resolveProjectRootForConversation } from './fileHandlers'

// ──────────────────────────────────────────────────────────────────────────
// Agent Skills —— 本地技能文件访问
//
// 技能只存在用户电脑本地，服务端不存储。三档目录（优先级：项目 > 市场 > 全局）：
//   项目技能：<项目根>/.nova/skills/<skill-name>/SKILL.md  （仅对该项目生效，可提交 git）
//   市场技能：~/.nova/plugins/<uid>/<device>/{skills, 包内 skills}/  （按账号 × 设备隔离）
//   全局技能：~/.nova/skills/<skill-name>/SKILL.md        （机器级，对所有项目生效）
// 同名冲突时高优先级档覆盖低优先级档（Q5）。
//
// 这些操作刻意不走 fileHandlers 的 authorize：技能目录可能落在项目根之外
// （全局技能在 home 下），会被项目沙箱拦截。这里改用「技能根之内」的自有校验。
// ──────────────────────────────────────────────────────────────────────────

/** 相对技能根的目录片段。 */
const SKILL_DIR = join('.nova', 'skills')

/** 每个技能目录的入口文件。 */
const SKILL_FILE = 'SKILL.md'

/** 技能名规则：小写字母/数字/连字符，≤64，与目录名一致。 */
const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

/** 账号合法时返回租户上下文；否则 null（未登录不扫描任何市场技能）。 */
function tenantOf(userId?: number | null): TenantContext | null {
  if (typeof userId !== 'number' || !Number.isInteger(userId) || userId <= 0) return null
  return { userId, deviceId: getDeviceId() }
}

/**
 * 技能扫描根（按优先级从低到高排列，去重时后写覆盖）：
 * 全局手工 → 旧市场（迁移前只读）→ 新市场（含包内 skills/）→ 项目级。
 */
function skillRoots(projectPath?: string | null, userId?: number | null) {
  const t = tenantOf(userId)
  const project = projectPath && projectPath.trim() ? join(projectPath.trim(), SKILL_DIR) : null
  return buildSkillRoots({
    globalRoot: join(homedir(), SKILL_DIR),
    legacyPluginRoots: t ? listPluginSkillRoots(legacyPluginRoot(t)) : [],
    pluginRoots: t ? listPluginSkillRoots(pluginRoot(t)) : [],
    projectRoot: project
  })
}

/**
 * 极简 YAML frontmatter 解析器（不引依赖）：只认 `---` 围栏内的 `key: value`，
 * 去引号，支持 `|` / `>` 块标量。仅取 name / description 两个键，其余忽略。
 * 解析失败一律返回空元数据，交由调用方回退目录名。
 */
function parseFrontmatter(content: string): {
  name?: string
  description?: string
  body: string
} {
  const text = content.replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { body: text }

  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i
      break
    }
  }
  if (end === -1) return { body: text }

  const meta: Record<string, string> = {}
  let i = 1
  while (i < end) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i])
    if (!m) {
      i++
      continue
    }
    const key = m[1].toLowerCase()
    const raw = m[2].trim()

    // 块标量：| 保留换行，> 折成空格。
    if (/^[|>][-+]?$/.test(raw)) {
      const block: string[] = []
      i++
      while (i < end && (lines[i].trim() === '' || /^\s/.test(lines[i]))) {
        block.push(lines[i].replace(/^\s+/, ''))
        i++
      }
      meta[key] = block.join(raw.startsWith('>') ? ' ' : '\n').trim()
      continue
    }

    let value = raw
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    meta[key] = value
    i++
  }

  return { name: meta.name, description: meta.description, body: lines.slice(end + 1).join('\n') }
}

/** 读取单个技能目录的元数据；缺 SKILL.md 视为不是技能，返回 null。 */
async function readSkillMeta(
  dir: string,
  dirName: string
): Promise<{ name: string; description: string } | null> {
  let content: string
  try {
    content = await readFile(join(dir, SKILL_FILE), 'utf-8')
  } catch {
    return null
  }
  const fm = parseFrontmatter(content)
  const name = fm.name?.trim() || dirName
  return { name, description: (fm.description ?? '').trim() }
}

/** 全量收集（不去重）：同一 name 在不同档会各留一条，供按 scope 定向管理。 */
async function collectSkills(
  projectPath?: string | null,
  userId?: number | null
): Promise<SkillInfo[]> {
  const out: SkillInfo[] = []
  for (const root of skillRoots(projectPath, userId)) {
    let entries: import('fs').Dirent[]
    try {
      entries = await readdir(root.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      // 隐藏目录（如升级回滚副本 `.<name>.previous`）不是技能。
      if (entry.name.startsWith('.')) continue
      const dir = join(root.dir, entry.name)
      const meta = await readSkillMeta(dir, entry.name)
      if (!meta) continue
      out.push({ name: meta.name, description: meta.description, scope: root.scope, dir })
    }
  }
  return out
}

/** 同名去重：高优先级档覆盖低优先级档（项目 > 市场 > 全局）；按 scope 再按名称排序。 */
function dedupeSkills(all: SkillInfo[]): SkillInfo[] {
  return dedupeByPriority(all).sort((a, b) =>
    a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === 'global' ? -1 : 1
  )
}

async function scanSkills(
  projectPath?: string | null,
  userId?: number | null
): Promise<SkillInfo[]> {
  return dedupeSkills(await collectSkills(projectPath, userId))
}

/** 词法越界校验：target 必须落在 baseDir 之内（含自身）。 */
function ensureInside(baseDir: string, target: string): string {
  const abs = resolve(baseDir, target)
  const rel = relative(baseDir, abs)
  if (rel === '' || rel === '.') return abs
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('路径超出技能目录范围')
  }
  return abs
}

/** 定位某档下的技能目录；不存在返回 null。 */
async function findSkillDir(
  name: string,
  scope: SkillScope,
  projectPath?: string | null
): Promise<string | null> {
  const all = await collectSkills(projectPath)
  const hit = all.find((s) => s.name === name && s.scope === scope)
  return hit ? hit.dir : null
}

/** 把描述压成单行，避免破坏 frontmatter 结构。 */
function oneLine(description: string): string {
  return description.replace(/\s+/g, ' ').trim()
}

function fail(error: string): SkillOpResult {
  return { ok: false, error }
}

// ──────────────────────────────────────────────────────────────────────────
// Handlers
// ──────────────────────────────────────────────────────────────────────────

async function handleScan(
  _event: Electron.IpcMainInvokeEvent,
  projectPath?: string | null,
  userId?: number | null
): Promise<SkillInfo[]> {
  try {
    return await scanSkills(projectPath, userId)
  } catch {
    return []
  }
}

/**
 * 执行技能：读取正文（file 缺省为 SKILL.md）或正文引用的附加文件。
 * 走前端工具回填链路，因此返回 ToolExecutionResult。
 *
 * 定位技能目录优先用显式 projectPath（管理界面按当前项目读），
 * 否则以会话沙箱根为准（模型调用的 run_skill 只知道 conversationId）。
 */
async function handleRun(
  _event: Electron.IpcMainInvokeEvent,
  name: string,
  file?: string,
  conversationId?: number,
  projectPath?: string | null,
  userId?: number | null
): Promise<ToolExecutionResult> {
  const started = Date.now()
  try {
    if (!name || typeof name !== 'string') {
      return { success: false, error: '缺少技能名' }
    }
    // 项目根：优先显式传入（管理界面按当前项目读）；否则取会话沙箱根。
    // 两者都拿不到时（未选文件夹、无会话）仍按「仅全局技能」继续 —— 全局技能与项目无关。
    let root: string | null = null
    if (projectPath && projectPath.trim()) {
      root = projectPath.trim()
    } else {
      try {
        root = await resolveProjectRootForConversation(conversationId)
      } catch {
        root = null
      }
    }
    const all = await scanSkills(root, userId)
    const skill = all.find((s) => s.name === name)
    if (!skill) {
      return { success: false, error: `未找到技能：${name}` }
    }
    const rel = file && file.trim() ? file.trim() : SKILL_FILE
    const abs = ensureInside(skill.dir, rel)
    const data = await readFile(abs, 'utf-8')
    return { success: true, data, durationMs: Date.now() - started }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { success: false, error: `读取技能失败：${msg}`, durationMs: Date.now() - started }
  }
}

async function handleWrite(
  _event: Electron.IpcMainInvokeEvent,
  name: string,
  scope: SkillScope,
  content: string,
  projectPath?: string | null
): Promise<SkillOpResult> {
  try {
    if (typeof content !== 'string') return fail('content 必须是字符串')
    const dir = await findSkillDir(name, scope, projectPath)
    if (!dir) return fail(`未找到技能：${name}`)
    await writeFile(join(dir, SKILL_FILE), content, 'utf-8')
    return { ok: true }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

async function handleCreate(
  _event: Electron.IpcMainInvokeEvent,
  name: string,
  description: string,
  scope: SkillScope,
  projectPath?: string | null
): Promise<SkillOpResult> {
  try {
    if (!SKILL_NAME_RE.test(name ?? '')) {
      return fail('技能名只能用小写字母、数字与连字符（≤64）')
    }
    const root = skillRoots(projectPath).find((r) => r.scope === scope)
    if (!root) return fail('未设置项目根目录，无法创建局部技能')
    const dir = join(root.dir, name)

    try {
      await stat(dir)
      return fail(`技能已存在：${name}`)
    } catch {
      // 目录不存在，继续创建。
    }

    await mkdir(dir, { recursive: true })
    const desc = oneLine(description ?? '')
    const template =
      `---\nname: ${name}\ndescription: ${desc}\n---\n\n` +
      `# ${name}\n\n在这里描述这个技能做什么、什么时候用，以及具体步骤。\n`
    await writeFile(join(dir, SKILL_FILE), template, 'utf-8')
    return { ok: true }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

async function handleDelete(
  _event: Electron.IpcMainInvokeEvent,
  name: string,
  scope: SkillScope,
  projectPath?: string | null
): Promise<SkillOpResult> {
  try {
    const root = skillRoots(projectPath).find((r) => r.scope === scope)
    const dir = await findSkillDir(name, scope, projectPath)
    if (!root || !dir) return fail(`未找到技能：${name}`)
    // 只允许删技能根的直接子目录，杜绝误删技能根本身或越界目录。
    if (resolve(dir) === resolve(root.dir)) return fail('拒绝删除技能根目录')
    ensureInside(root.dir, dir)
    await rm(dir, { recursive: true, force: true })
    return { ok: true }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

/**
 * Register skill IPC handlers on ipcMain. Must be called during
 * app.whenReady(), alongside registerFileHandlers().
 */
export function registerSkillHandlers(): void {
  // 启动时确保全局技能目录存在（只在 home 下，失败静默——扫描对缺失目录本就容错）。
  // 局部技能目录不在这里建：它落在项目根内，主动创建会污染用户仓库，改用按需创建。
  mkdir(join(homedir(), SKILL_DIR), { recursive: true }).catch(() => {})

  ipcMain.handle(IPC_CHANNELS.SKILL_SCAN, handleScan)
  ipcMain.handle(IPC_CHANNELS.SKILL_RUN, handleRun)
  ipcMain.handle(IPC_CHANNELS.SKILL_WRITE, handleWrite)
  ipcMain.handle(IPC_CHANNELS.SKILL_CREATE, handleCreate)
  ipcMain.handle(IPC_CHANNELS.SKILL_DELETE, handleDelete)
}