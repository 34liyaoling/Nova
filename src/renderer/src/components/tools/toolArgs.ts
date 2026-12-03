import { argLabelOf } from '@shared/toolContract'

/**
 * 工具参数 → 可渲染的键值对。
 *
 * <p>工具调用卡与审批卡共用这一份：两处原先各写了一套 `formatArguments` + 中文标签表，
 * 标签已经开始分叉（一处「列出目录」、一处「浏览目录」）。</p>
 *
 * <p>返回值同时保留原始参数名与展示名：**样式判定必须用原始名**（`content` / `oldText`
 * 这类长文本要换行展示），展示用中文名。此前用中文名做正则判定，导致长文本样式从未生效。</p>
 */
export interface FormattedArg {
  /** 原始参数名，用于样式判定与 React key。 */
  key: string
  /** 展示用中文名。 */
  label: string
  value: string
}

/**
 * 通用参数中文名：MCP 工具的参数没有契约登记，靠这张兜底表。
 * 契约里登记过的工具优先用契约的 argLabels。
 */
const COMMON_LABELS: Record<string, string> = {
  path: '路径',
  dirPath: '目录',
  filePath: '文件',
  command: '命令',
  content: '内容',
  oldText: '原文本',
  newText: '新文本',
  cwd: '工作目录',
  query: '关键词',
  tool: '子工具',
  arguments: '参数',
  name: '名称',
  file: '附加文件',
  taskId: '任务',
  title: '标题',
  offset: '起始行',
  limit: '行数',
  timeoutMs: '超时',
  background: '后台运行',
  waitMs: '等待',
  cursor: '游标'
}

function labelOf(toolName: string | undefined, key: string): string {
  const fromContract = argLabelOf(toolName, key)
  if (fromContract !== key) return fromContract
  return COMMON_LABELS[key] ?? key
}

function stringify(val: unknown): string {
  if (typeof val === 'string') return val
  if (typeof val === 'object' && val !== null) return JSON.stringify(val)
  return String(val)
}

export function formatToolArguments(
  raw?: string | Record<string, unknown>,
  toolName?: string
): FormattedArg[] {
  if (!raw) return []

  let obj: Record<string, unknown>
  if (typeof raw === 'object') {
    obj = raw
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return [{ key: 'arguments', label: '参数', value: raw }]
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [{ key: 'arguments', label: '参数', value: String(parsed) }]
    }
    obj = parsed as Record<string, unknown>
  }

  return Object.entries(obj).map(([key, val]) => ({
    key,
    label: labelOf(toolName, key),
    value: stringify(val)
  }))
}

/** 需要多行展示的长文本参数（内容、补丁文本）。 */
export function isLongTextArg(key: string): boolean {
  return key === 'content' || key === 'oldText' || key === 'newText'
}
