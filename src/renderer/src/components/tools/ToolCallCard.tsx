import { useState, useMemo } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'
import { Collapse, Spinner } from '@/components/ui'
import {
  toolActionIcon,
  IconStatusSuccess,
  IconStatusError
} from '@/components/icons/NovaIcons'
import type { SSEEvent } from '@shared/types'
import { COMMAND_DENIED_PREFIX } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────────

export type ToolCallStatus = 'pending' | 'executing' | 'success' | 'error' | 'cancelled'

export interface ToolCallCardProps {
  event: SSEEvent
  status?: ToolCallStatus
  result?: string
  /** When true, animates the status dot (active streaming). */
  isStreaming?: boolean
  /** When false, hides the status badge (e.g. historical tool calls whose
   *  real outcome isn't known). Defaults to true. */
  showStatus?: boolean
}

// ──────────────────────────────────────────────────────────────────────────
// Tool-name → icon / label mapping
// ──────────────────────────────────────────────────────────────────────────

const TOOL_LABEL_MAP: Record<string, string> = {
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  run_command: '执行命令',
  get_task_output: '查询任务输出',
  kill_task: '终止后台任务',
  list_directory: '列出目录',
  delete_file: '删除文件',
  search_files: '搜索文件',
  create_file: '创建文件',
  run_skill: '执行技能',
  web_search: '搜索网页'
}

/** 工具名 → 中文动作短语。右栏检视器复用同一份，两处标签不会分叉。 */
export function getToolLabel(toolName?: string): string {
  if (!toolName) return '工具调用'
  const mapped = TOOL_LABEL_MAP[toolName]
  if (mapped) return mapped
  // MCP 只读直出工具：mcp_ro__<server>__<tool> → 「MCP · 检索 · <tool>」。
  if (toolName.startsWith('mcp_ro__')) {
    const parts = toolName.split('__')
    const tool = parts.length >= 3 ? parts.slice(2).join('__') : toolName
    return `MCP · 检索 · ${tool}`
  }
  // MCP 通用通道工具名是运行期发现的动态集合，无法穷举：mcp__<server>__<tool> → 「MCP · <tool>」。
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__')
    const tool = parts.length >= 3 ? parts.slice(2).join('__') : toolName
    if (tool === 'call') return 'MCP · 执行'
    if (tool === 'describe') return 'MCP · 查询能力'
    return `MCP · ${tool}`
  }
  return toolName
}

// Verb prefix that conveys the lifecycle stage, Trae-style ("已搜索 6 个网页",
// "正在执行命令"…), so the summary line reads as an action in progress or done.
export const STATUS_VERB: Record<ToolCallStatus, string> = {
  pending: '待执行',
  executing: '正在执行',
  success: '已执行',
  error: '执行失败',
  cancelled: '已取消'
}

export const STATUS_DOT: Record<ToolCallStatus, string> = {
  pending: 'text-muted-foreground',
  executing: 'text-yellow-500 dark:text-yellow-400',
  success: 'text-emerald-500',
  error: 'text-red-500',
  cancelled: 'text-muted-foreground'
}

// ──────────────────────────────────────────────────────────────────────────
// Argument formatter
// ──────────────────────────────────────────────────────────────────────────

export interface FormattedArg {
  key: string
  value: string
}

const ARG_KEY_LABELS: Record<string, string> = {
  path: '路径',
  command: '命令',
  content: '内容',
  oldText: '原文本',
  newText: '新文本',
  cwd: '工作目录',
  query: '关键词',
  tool: '子工具',
  arguments: '参数'
}

/** 工具参数 → 可渲染的键值对（含中文键名）。 */
export function formatArguments(raw?: string | Record<string, unknown>): FormattedArg[] {
  if (!raw) return []
  let obj: Record<string, unknown>
  if (typeof raw === 'object') {
    obj = raw
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return [{ key: '参数', value: raw }]
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [{ key: '参数', value: String(parsed) }]
    }
    obj = parsed as Record<string, unknown>
  }

  return Object.entries(obj).map(([key, val]) => ({
    key: ARG_KEY_LABELS[key] ?? key,
    value:
      typeof val === 'string'
        ? val
        : typeof val === 'object' && val !== null
          ? JSON.stringify(val)
          : String(val)
  }))
}

/**
 * Build a compact "action + summary" line for the collapsed card header.
 * Pulls the most meaningful single argument (command/path) as a one-line
 * summary, mirroring Trae's "已搜索 6 个网页" affordance.
 */
function buildSummary(arg: string | undefined, label: string): {
  text: string
  emphasis?: string
} {
  if (!arg) return { text: label }
  let val: string | undefined
  try {
    const obj = JSON.parse(arg) as Record<string, unknown>
    const v = obj?.command ?? obj?.path ?? obj?.query ?? obj?.tool
    if (typeof v === 'string') val = v
  } catch {
    if (arg.length < 60) val = arg
  }
  if (!val) return { text: label }
  return { text: `${label}`, emphasis: val }
}

// ──────────────────────────────────────────────────────────────────────────
// Result: extract a quantifiable one-liner (Trae shows counts / exit status)
// ──────────────────────────────────────────────────────────────────────────

function buildResultSummary(
  raw?: string,
  status?: ToolCallStatus,
  toolName?: string
): { short?: string; long?: string } {
  if (!raw || raw.trim().length === 0) return {}
  const text = raw.trim()

  // run_command 返回 { status, stdout, exitCode, hint?, taskId? }；
  // get_task_output / kill_task 也带 status，但**语义不同**，见下面分支。
  try {
    const obj = JSON.parse(text)
    if (obj && typeof obj === 'object') {
      // 先看 status：转后台的任务 exitCode 是 null，若先按 exitCode 判断会被渲染成
      // 「已失败 · 退出码 null」，而它其实只是「还在跑」。
      const taskStatus = (obj as { status?: unknown }).status
      const stdoutLen =
        typeof obj.stdout === 'string' ? obj.stdout.trim().length : 0
      if (taskStatus === 'running') {
        // running 的含义随工具而变，一律翻成「已转后台」会误导判断：
        // - run_command：同步等待到期，命令被转后台继续跑 → 确实是「已转后台」；
        // - get_task_output：本次轮询到期、**所查任务**仍在跑 → 工具自己没被转后台，
        //   它只是「等到了时限、先交出当前快照」；
        // - kill_task：已发出终止，进程还没收尾。
        if (toolName === 'get_task_output') {
          const polled =
            typeof (obj as { output?: unknown }).output === 'string'
              ? (obj as { output: string }).output.trim().length
              : 0
          return {
            short:
              polled > 0
                ? `任务仍在运行 · 取得 ${polled} 字符`
                : '任务仍在运行 · 暂无新输出',
            long: text
          }
        }
        if (toolName === 'kill_task') {
          return { short: '正在终止任务', long: text }
        }
        return {
          short:
            stdoutLen > 0
              ? `已转后台运行 · 输出 ${stdoutLen} 字符`
              : '已转后台运行',
          long: text
        }
      }
      if (taskStatus === 'killed') {
        return {
          short: toolName === 'get_task_output' ? '所查任务已终止' : '已终止',
          long: text
        }
      }
      if (taskStatus === 'timeout') {
        return {
          short: toolName === 'get_task_output' ? '所查任务已超时终止' : '已超时终止',
          long: text
        }
      }

      const exitKey = 'exitCode' in obj ? String(obj.exitCode) : undefined
      // hint：主进程判定「缺运行时」后给的可执行建议。折叠行只放第一句
      // （完整建议在展开的原始结果里），否则一行塞不下。
      const hint =
        typeof (obj as { hint?: unknown }).hint === 'string'
          ? (obj as { hint: string }).hint.trim()
          : ''
      if (exitKey !== undefined) {
        const ok = Number(exitKey) === 0
        if (!ok && hint) {
          const firstClause = hint.split('。')[0]
          return { short: `已失败 · ${firstClause}`, long: text }
        }
        const short = ok
          ? stdoutLen > 0
            ? `已完成 · 输出 ${stdoutLen} 字符`
            : '已完成'
          : `已失败 · 退出码 ${exitKey}`
        return { short, long: text }
      }
    }
  } catch {
    // not JSON — fall through to plain text
  }
  return { long: text }
}

// ──────────────────────────────────────────────────────────────────────────
// Role dot (lightweight status marker, no heavy badge)
// ──────────────────────────────────────────────────────────────────────────

function RoleChiclet({
  status,
  denied = false
}: {
  status: ToolCallStatus
  /** 被安全策略拦下：不是故障，用中性色 +「已拦截」，不吓人。 */
  denied?: boolean
}) {
  const Icon =
    status === 'error'
      ? IconStatusError
      : status === 'success'
        ? IconStatusSuccess
        : undefined
  return (
    <span className="flex shrink-0 items-center gap-1">
      {status === 'executing' && (
        <Spinner size="sm" />
      )}
      {Icon ? <Icon className={cn('h-3.5 w-3.5', denied && 'text-muted-foreground')} /> : null}
      <span
        className={cn(
          'text-xs font-medium transition-colors duration-base ease-standard',
          denied ? 'text-muted-foreground' : STATUS_DOT[status]
        )}
      >
        {denied ? '已拦截' : STATUS_VERB[status]}
      </span>
    </span>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// Trae-style tool execution card
//
// Collapsed  : a single clickable summary row (icon + "已执行命令" + summary +
//              a finished count/pulse + chevron). No buried preview blocks.
// Expanded   : the underlying argument tree + raw result, joined to the
//              timeline by a leading vertical rule.
// ──────────────────────────────────────────────────────────────────────────

export function ToolCallCard({
  event,
  status = 'pending',
  result,
  isStreaming = false,
  showStatus = true
}: ToolCallCardProps) {
  const [expanded, setExpanded] = useState(false)

  /**
   * 安全策略拒绝 ≠ 执行失败。
   *
   * 前者是**可操作**的（换命令 / 调权限 / 手动放行），用中性色内联提示即可；
   * 红色只留给真的跑挂的命令。完全隐藏也不行：用户会不知道命令被拦过，
   * 模型也会原样重试同一条。业界（Claude Code / Cursor）都是「显示 + 中性色 + 可展开」。
   */
  const policyDenied = status === 'error' && Boolean(result?.includes(COMMAND_DENIED_PREFIX))

  const Icon = toolActionIcon(event.toolName)
  const label = getToolLabel(event.toolName)
  const args = useMemo(() => formatArguments(event.arguments), [event.arguments])
  const summary = useMemo(
    () => buildSummary(
      typeof event.arguments === 'object'
        ? JSON.stringify(event.arguments)
        : event.arguments,
      label
    ),
    [event.arguments, label]
  )
  const resultSummary = useMemo(
    () => buildResultSummary(result, status, event.toolName),
    [result, status, event.toolName]
  )

  const hasArgs = args.length > 0
  const hasResult = Boolean(resultSummary.long)

  return (
    <div className="group -mx-1">
      {/* ── Collapsed summary row (click → expand) ─────────────────────── */}
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className={cn(
          'flex w-full items-center gap-2.5 rounded-md px-1 py-1 text-left transition-colors duration-fast ease-standard',
          'hover:bg-muted/40',
          expanded && 'bg-muted/30'
        )}
        aria-expanded={expanded}
      >
        {/* Icon medallion */}
        <span
          className={cn(
            'flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors duration-base ease-standard',
            status === 'error' && !policyDenied
              ? 'text-red-500'
              : 'text-muted-foreground'
          )}
        >
          <Icon className="h-3.5 w-3.5" />
        </span>

        {/* Action phrase + inline summary */}
        <span className="min-w-0 flex-1 truncate">
          <span className="text-sm text-foreground">{label}</span>
          {summary.emphasis ? (
            <span
              className={cn(
                'ml-1.5 font-mono text-xs',
                status === 'error' && !policyDenied
                  ? 'text-red-500'
                  : 'text-muted-foreground'
              )}
            >
              {summary.emphasis}
            </span>
          ) : null}
        </span>

        {/* Finished quantifier / status */}
        {showStatus ? (
          <span className="flex shrink-0 items-center gap-1">
            {resultSummary.short ? (
              <span
                className={cn(
                  'flex items-center gap-1 text-xs transition-colors duration-base ease-standard',
                  status === 'error' && !policyDenied
                    ? 'text-red-500'
                    : status === 'success'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-muted-foreground'
                )}
              >
                {resultSummary.short}
              </span>
            ) : (
              <RoleChiclet status={status} denied={policyDenied} />
            )}
          </span>
        ) : null}

        {/* Hover chevron */}
        <ChevronRight
          className={cn(
            'h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-fast ease-standard group-hover:text-muted-foreground',
            expanded && 'rotate-90'
          )}
        />
      </button>

      {/* ── Expanded body: argument tree + result, joined by a vertical rule ── */}
      <Collapse open={expanded} className="ml-[11px] border-l border-border pl-3">
        <div className="pt-1">
          {/* Arguments (the "what produced this") */}
          {hasArgs && (
            <dl className="space-y-2">
              {args.map((arg) => (
                <div key={arg.key} className="flex gap-2 py-0.5 text-xs">
                  <dt className="shrink-0 font-medium text-muted-foreground">
                    {arg.key}
                  </dt>
                  <dd
                    className={cn(
                      'min-w-0 break-all text-foreground',
                      /^(content|oldText|newText)$/.test(arg.key)
                        ? 'max-h-24 overflow-hidden whitespace-pre-wrap font-mono leading-relaxed'
                        : 'truncate font-mono'
                    )}
                  >
                    {arg.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {/* Raw result */}
          {hasResult && (
            <div className={cn(hasArgs && 'mt-2 border-t border-border/60 pt-2')}>
              <p className="mb-1 text-xs font-medium text-muted-foreground">
                结果
              </p>
              <pre
                className={cn(
                  'max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-sunken px-3 py-2 font-mono text-xs leading-relaxed',
                  policyDenied
                    ? 'text-muted-foreground'
                    : status === 'error'
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-foreground'
                )}
              >
                {resultSummary.long}
              </pre>
            </div>
          )}
        </div>
      </Collapse>
    </div>
  )
}

export default ToolCallCard