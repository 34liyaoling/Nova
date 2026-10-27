import { readdir, readFile } from 'fs/promises'
import { join } from 'path'
import type { AgentDefinition } from '../../shared/types'

/** 专家 code 与工具名共用的安全字符集：进工具名 / 进路径，都必须无歧义。 */
export const AGENT_CODE_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/

export interface ParsedAgentMarkdown {
  name?: string
  description?: string
  model?: string
  tools?: string[]
  content: string
}

function unquote(value: string): string {
  const v = value.trim()
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1)
  }
  return v
}

function parseTools(value: string): string[] | undefined {
  const raw = unquote(value)
  if (!raw) return undefined
  let items: string[]
  if (raw.startsWith('[') && raw.endsWith(']')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      items = Array.isArray(parsed) ? parsed.map(String) : []
    } catch {
      items = raw.slice(1, -1).split(',')
    }
  } else {
    items = raw.split(',')
  }
  const tools = items.map((s) => s.trim()).filter(Boolean)
  return tools.length > 0 ? tools : undefined
}

/**
 * 解析专家 Markdown：YAML frontmatter + 正文。
 *
 * <p>容错优先：没有 frontmatter 时，整份文本当正文；缺 name 时由调用方用 code 兜底。
 * 只解析需要的少数字段，不引入 YAML 依赖。</p>
 */
export function parseAgentMarkdown(markdown: string): ParsedAgentMarkdown {
  const text = markdown.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { content: text.trim() }

  const head = match[1]
  const body = match[2].trim()
  const result: ParsedAgentMarkdown = { content: body }
  for (const line of head.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (!value) continue
    if (key === 'name') result.name = unquote(value)
    else if (key === 'description') result.description = unquote(value)
    else if (key === 'model') result.model = unquote(value)
    else if (key === 'tools') result.tools = parseTools(value)
  }
  return result
}

/**
 * 把一份 AGENT.md 归一成请求可用的专家定义。
 *
 * @param code 目录名（新布局 `<code>.md` 或旧布局 `<code>/AGENT.md`）
 * @returns 非法 code、空正文时返回 null —— 上层跳过并继续扫描，不让单个坏包拖垮整次扫描。
 */
export function toAgentDefinition(code: string, markdown: string): AgentDefinition | null {
  if (!AGENT_CODE_RE.test(code) || code.length > 64) return null
  const parsed = parseAgentMarkdown(markdown)
  const content = parsed.content.trim()
  if (!content) return null
  const name = parsed.name?.trim() || code
  const description = parsed.description?.trim() || `市场专家「${name}」`
  return {
    code,
    name,
    description,
    content,
    ...(parsed.model && parsed.model !== 'deepseek' ? { model: parsed.model } : {}),
    ...(parsed.tools && parsed.tools.length > 0 ? { tools: parsed.tools } : {})
  }
}

/**
 * 扫描一个 agents 目录，返回可上送的专家定义。
 *
 * <p>兼容两种布局：新布局 {@code <code>.md}，旧布局 {@code <code>/AGENT.md}。
 * 单个坏包（缺文件 / 非法 code / 空正文）只跳过，不影响其它专家。</p>
 *
 * @param agentsDir 形如 {@code <userData>/market/<userId>/<deviceId>/agents}
 */
export async function scanAgentsDir(agentsDir: string): Promise<AgentDefinition[]> {
  const entries = await readdir(agentsDir, { withFileTypes: true }).catch(() => null)
  if (!entries) return []

  const agents: AgentDefinition[] = []
  for (const entry of entries) {
    if (agents.length >= 100) break
    if (entry.name.startsWith('.')) continue
    let code = ''
    let file = ''
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      code = entry.name.slice(0, -3)
      file = join(agentsDir, entry.name)
    } else if (entry.isDirectory()) {
      code = entry.name
      file = join(agentsDir, entry.name, 'AGENT.md')
    } else {
      continue
    }
    try {
      const markdown = await readFile(file, 'utf-8')
      const agent = toAgentDefinition(code, markdown)
      if (agent) agents.push(agent)
    } catch {
      // 跳过坏包。
    }
  }
  return agents
}
