import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  FolderLock,
  Gauge,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2
} from 'lucide-react'
import { Badge, Button, Input, SectionLabel, Spinner, showToast } from '@/components/ui'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { getAgentPolicy } from '@/services/policy'
import type {
  SandboxApprovalPolicy,
  SandboxFileAccess,
  SandboxOpKind,
  SandboxStatus
} from '@shared/types'

/**
 * 设置 →「权限」：权限中心。
 *
 * <h3>为什么不是「一个数字输入框」</h3>
 * 旧页面只有一个「确认框等待时间」，而真正的授权入口（档位）在聊天输入框底部，
 * 越界授权记录则完全不可见。结果是：用户想调权限时打开设置找不到，看到的那个
 * 数字还不是它以为的那个超时。这一页按「能力 × 打扰」两个维度重排：
 *
 * <ol>
 *   <li><b>文件访问</b>：只读 / 可写 —— 本地沙箱边界，决定 AI 能不能改盘；</li>
 *   <li><b>工具审批</b>：每次确认 / 仅危险操作 / 全部免确认 —— 决定后端要不要弹审批卡；</li>
 *   <li><b>自动批准规则</b>：细粒度覆盖审批强度（只减少打扰，不扩大访问范围）；</li>
 *   <li><b>已记住的授权</b>：越界访问给过的放行，逐条可见、可撤销；</li>
 *   <li><b>两个超时</b>：本机可调，后端只读展示 —— 分开写，避免"改了没生效"。</li>
 * </ol>
 *
 * <p>所有「放宽」方向的变更都由主进程弹**原生**确认框；用户取消时返回旧状态，
 * 这里必须用返回值回写，不能只做乐观更新（否则界面显示已放宽、实际没生效）。</p>
 */

const FILE_ACCESS_OPTIONS: Array<{ key: SandboxFileAccess; label: string; desc: string }> = [
  {
    key: 'readonly',
    label: '只读',
    desc: '只能读取工作目录内的文件；不能写入、不能执行命令'
  },
  {
    key: 'write',
    label: '可写',
    desc: '可在工作目录内读写、执行命令；访问目录外时逐次确认'
  }
]

const APPROVAL_OPTIONS: Array<{ key: SandboxApprovalPolicy; label: string; desc: string }> = [
  {
    key: 'strict',
    label: '每次确认',
    desc: '写文件、删文件、执行命令、MCP 调用都先问你'
  },
  {
    key: 'danger-only',
    label: '仅危险操作',
    desc: '只在删除、执行命令、MCP 调用时问你（写文件由本地授权把关）'
  },
  {
    key: 'never',
    label: '全部免确认',
    desc: '不再逐次审批；访问工作目录外时仍会确认'
  }
]

const KIND_LABEL: Record<SandboxOpKind, string> = {
  read: '读取',
  write: '写入',
  command: '命令'
}

/**
 * 快捷添加的常用规则：省得用户记工具名。
 * 刻意不放 run_command / delete_file —— 这两个不允许被 allow 规则放宽（后端会忽略），
 * 放上去只会让用户点了之后发现「没生效」。
 */
const COMMON_RULES = ['write_file', 'edit_file']

function formatTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`
}

export function SandboxSettingsPanel(): JSX.Element {
  const [status, setStatus] = useState<SandboxStatus | null>(null)
  const [loading, setLoading] = useState(true)
  /** 读取失败：显示错误条 + 重试，而不是让保存按钮永久禁用（旧页面的坑）。 */
  const [loadError, setLoadError] = useState<string | null>(null)
  const [savingMode, setSavingMode] = useState(false)
  const [savingTimeout, setSavingTimeout] = useState(false)
  const [timeoutDraft, setTimeoutDraft] = useState('')
  const [ruleDraft, setRuleDraft] = useState('')
  const [ruleAction, setRuleAction] = useState<'allow' | 'deny'>('allow')
  /**
   * 后端审批超时：来自服务端 `agent.approval.timeout-seconds`，必须真去拿。
   * null = 拉取失败（或未登录），界面显示「由服务端配置」而不是编一个数字。
   */
  const [backendTimeoutSec, setBackendTimeoutSec] = useState<number | null>(null)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setLoadError(null)
    const api = window.nova
    if (!api?.getSandboxStatus) {
      setLoadError('当前环境不支持权限设置（非桌面端）')
      setLoading(false)
      return
    }
    try {
      const s = await api.getSandboxStatus()
      setStatus(s)
      setTimeoutDraft(String(s.confirmTimeoutSec))
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : '读取权限设置失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    // 后端审批超时走 HTTP（服务端配置），与本地 IPC 分开拉：失败不影响本地设置可用，
    // 只是这一行显示成「由服务端配置」。
    void getAgentPolicy()
      .then((p) => setBackendTimeoutSec(p.approvalTimeoutSeconds))
      .catch(() => setBackendTimeoutSec(null))
  }, [load])

  const applyMode = async (patch: {
    fileAccess?: SandboxFileAccess
    approvalPolicy?: SandboxApprovalPolicy
  }): Promise<void> => {
    const api = window.nova
    if (!api?.setSandboxMode) return
    setSavingMode(true)
    try {
      const res = await api.setSandboxMode(patch)
      // 主进程是权威：无论成功与否都用返回的快照回写（取消时它就是旧值）。
      setStatus(res.status)
      // 输入框底部的档位徽标读的是 store.sandboxLevel。两处入口改的是同一份状态，
      // 不回写就会出现「设置页已改成只读、输入框仍显示标准」的分裂。
      useWorkspaceStore.getState().adoptSandboxLevel(res.status.permission)
      showToast(res.ok ? 'success' : 'info', res.ok ? '已更新权限设置' : '已取消，权限未改变')
    } catch {
      showToast('error', '更新权限失败，请重试')
      void load()
    } finally {
      setSavingMode(false)
    }
  }

  const persistTimeout = async (n: number): Promise<void> => {
    if (!Number.isFinite(n) || n <= 0) {
      showToast('error', '请输入有效的秒数')
      return
    }
    setSavingTimeout(true)
    try {
      const res = await window.nova.setSandboxSettings({ confirmTimeoutSec: n })
      setTimeoutDraft(String(res.confirmTimeoutSec))
      setStatus((cur) => (cur ? { ...cur, confirmTimeoutSec: res.confirmTimeoutSec } : cur))
      showToast('success', `已保存：确认框等待 ${res.confirmTimeoutSec} 秒`)
    } catch {
      showToast('error', '保存失败，请重试')
    } finally {
      setSavingTimeout(false)
    }
  }

  const saveTimeout = (): Promise<void> => persistTimeout(Number(timeoutDraft))

  /** 恢复默认要**立即落盘**：只把输入框改成 120 而不保存，用户会以为已经生效。 */
  const restoreDefaultTimeout = (): Promise<void> => persistTimeout(120)

  const addRule = async (tool: string, action: 'allow' | 'deny'): Promise<void> => {
    const name = tool.trim()
    if (!name) {
      showToast('error', '请填写工具名')
      return
    }
    try {
      const res = await window.nova.upsertSandboxRule({ tool: name, action })
      setStatus((cur) => (cur ? { ...cur, rules: res.rules } : cur))
      if (!res.ok) {
        showToast(
          res.reason === 'rejected' ? 'error' : 'info',
          res.reason === 'rejected'
            ? '这条规则不会被采纳：命令 / 删除类工具只能通过切换档位放宽，也不支持单独的 *'
            : '已取消，规则未添加'
        )
        return
      }
      setRuleDraft('')
      showToast('success', `已添加规则：${name}`)
    } catch {
      showToast('error', '添加规则失败，请重试')
    }
  }

  const removeRule = async (tool: string): Promise<void> => {
    try {
      const res = await window.nova.removeSandboxRule(tool)
      setStatus((cur) => (cur ? { ...cur, rules: res.rules } : cur))
    } catch {
      showToast('error', '删除规则失败，请重试')
    }
  }

  const clearRules = async (): Promise<void> => {
    try {
      const res = await window.nova.clearSandboxRules()
      setStatus((cur) => (cur ? { ...cur, rules: res.rules } : cur))
      showToast('success', '已清空规则')
    } catch {
      showToast('error', '清空规则失败，请重试')
    }
  }

  const revokeGrant = async (root: string): Promise<void> => {
    try {
      const res = await window.nova.revokeSandboxGrant(root)
      setStatus((cur) => (cur ? { ...cur, grants: res.grants } : cur))
      showToast('success', '已撤销该路径的授权')
    } catch {
      showToast('error', '撤销失败，请重试')
    }
  }

  const revokeAll = async (): Promise<void> => {
    try {
      const res = await window.nova.revokeAllSandboxGrants()
      setStatus((cur) => (cur ? { ...cur, grants: res.grants } : cur))
      showToast('success', '已撤销全部越界授权')
    } catch {
      showToast('error', '撤销失败，请重试')
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <Spinner size="sm" />
        正在读取权限设置…
      </div>
    )
  }

  if (loadError || !status) {
    return (
      <div className="space-y-3">
        <SectionLabel>权限</SectionLabel>
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-foreground">无法读取权限设置</div>
              <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
                {loadError ?? '未知错误'}
              </p>
              <Button size="sm" className="mt-2" onClick={() => void load()}>
                重试
              </Button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const timeoutDirty =
    Number(timeoutDraft) !== status.confirmTimeoutSec && Number(timeoutDraft) > 0

  return (
    <div className="space-y-5">
      <SectionLabel>权限</SectionLabel>

      {/* ── 维度一：文件访问 ───────────────────────────────────────────── */}
      <div className="rounded-lg border border-border p-4">
        <div className="flex items-start gap-2.5">
          <FolderLock className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-foreground">文件访问</div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
              决定 AI 能不能修改你磁盘上的文件。由主进程强制执行，不受后端影响。
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2">
              {FILE_ACCESS_OPTIONS.map((opt) => {
                const active = status.fileAccess === opt.key
                return (
                  <button
                    key={opt.key}
                    type="button"
                    disabled={savingMode}
                    onClick={() => void applyMode({ fileAccess: opt.key })}
                    className={
                      'rounded-lg border p-3 text-left transition-colors disabled:opacity-60 ' +
                      (active
                        ? 'border-primary/50 bg-primary/5'
                        : 'border-border hover:border-primary/30 hover:bg-muted/40')
                    }
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-foreground">{opt.label}</span>
                      {active ? <Badge variant="default">当前</Badge> : null}
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                      {opt.desc}
                    </p>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {/* ── 维度二：工具审批 ───────────────────────────────────────────── */}
      <div className="rounded-lg border border-border p-4">
        <div className="flex items-start gap-2.5">
          <Gauge className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-foreground">工具审批</div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
              决定哪些工具调用需要你点「允许」。放宽会弹出系统确认框，收紧不需要。
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground/80">
              范围：客户端的文件 / 命令工具与 MCP 工具。服务端的检索、记忆类工具由服务端
              白名单控制，不经过这张审批卡。
            </p>
            <div className="mt-3 space-y-2">
              {APPROVAL_OPTIONS.map((opt) => {
                const active = status.approvalPolicy === opt.key
                return (
                  <button
                    key={opt.key}
                    type="button"
                    disabled={savingMode}
                    onClick={() => void applyMode({ approvalPolicy: opt.key })}
                    className={
                      'flex w-full items-start gap-2.5 rounded-lg border p-3 text-left transition-colors disabled:opacity-60 ' +
                      (active
                        ? 'border-primary/50 bg-primary/5'
                        : 'border-border hover:border-primary/30 hover:bg-muted/40')
                    }
                  >
                    <span
                      className={
                        'mt-1 h-3 w-3 shrink-0 rounded-full border ' +
                        (active ? 'border-primary bg-primary' : 'border-border')
                      }
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-foreground">{opt.label}</span>
                        {active ? <Badge variant="default">当前</Badge> : null}
                        {opt.key === 'never' ? <Badge variant="error">风险较高</Badge> : null}
                      </span>
                      <span className="mt-1 block text-[11px] leading-relaxed text-muted-foreground">
                        {opt.desc}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {/* ── 自动批准规则 ───────────────────────────────────────────────── */}
      <div className="rounded-lg border border-border p-4">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[13px] font-medium text-foreground">自动批准规则</div>
              {status.rules.length > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => void clearRules()}>
                  清空
                </Button>
              ) : null}
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
              对单个工具的覆盖规则，用来减少重复确认。它只影响「问不问」，不改变 AI
              能访问哪些路径 —— 那由上面的「文件访问」和工作目录决定。支持尾部通配，如{' '}
              <code className="font-mono text-[11px]">mcp__github__*</code>。
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground/80">
              「执行命令」「删除文件」不能被规则放宽（要在上面切换档位，并经系统确认）；
              单独的 <code className="font-mono">*</code> 会被忽略。
            </p>

            {status.rules.length === 0 ? (
              <p className="mt-3 rounded-lg bg-muted/50 px-3 py-2 text-[12px] text-muted-foreground">
                还没有规则。所有工具按上面的「工具审批」策略执行。
              </p>
            ) : (
              <ul className="mt-3 space-y-1.5">
                {status.rules.map((r) => (
                  <li
                    key={r.tool}
                    className="flex items-center gap-2 rounded-lg border border-border/70 px-3 py-2"
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-foreground">
                      {r.tool}
                    </span>
                    <Badge variant={r.action === 'allow' ? 'default' : 'error'}>
                      {r.action === 'allow' ? '免审批' : '始终询问'}
                    </Badge>
                    <button
                      type="button"
                      onClick={() => void removeRule(r.tool)}
                      aria-label={`删除规则 ${r.tool}`}
                      className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Input
                value={ruleDraft}
                onChange={(e) => setRuleDraft(e.target.value)}
                placeholder="工具名，如 run_command"
                className="w-48"
                aria-label="规则工具名"
              />
              <select
                value={ruleAction}
                onChange={(e) => setRuleAction(e.target.value as 'allow' | 'deny')}
                className="h-9 rounded-md border border-border bg-card px-2 text-[12px] text-foreground"
                aria-label="规则动作"
              >
                <option value="allow">免审批</option>
                <option value="deny">始终询问</option>
              </select>
              <Button size="sm" onClick={() => void addRule(ruleDraft, ruleAction)}>
                <Plus className="mr-1 h-3.5 w-3.5" />
                添加
              </Button>
              <span className="text-[11px] text-muted-foreground">常用：</span>
              {COMMON_RULES.map((tool) => (
                <button
                  key={tool}
                  type="button"
                  onClick={() => void addRule(tool, 'allow')}
                  className="rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {tool}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ── 已记住的授权 ───────────────────────────────────────────────── */}
      <div className="rounded-lg border border-border p-4">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[13px] font-medium text-foreground">已记住的授权</div>
              {status.grants.length > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => void revokeAll()}>
                  全部撤销
                </Button>
              ) : null}
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
              你在越界确认里点过「允许」的路径。授权按操作类型记录：允许过读取，不代表也能写入。
              切换到「只读」或更换工作目录会清空这里的记录。
            </p>

            {status.grants.length === 0 ? (
              <p className="mt-3 rounded-lg bg-muted/50 px-3 py-2 text-[12px] text-muted-foreground">
                还没有对工作目录之外授权过任何操作。
              </p>
            ) : (
              <ul className="mt-3 space-y-1.5">
                {status.grants.map((g) => (
                  <li
                    key={g.root}
                    className="flex items-start gap-2 rounded-lg border border-border/70 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-[12px] text-foreground">{g.root}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {g.kinds.map((k) => (
                          <Badge key={k} variant="default">
                            {KIND_LABEL[k]}
                          </Badge>
                        ))}
                        <span className="text-[11px] text-muted-foreground">
                          {formatTime(g.grantedAt)}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void revokeGrant(g.root)}
                      aria-label={`撤销 ${g.root} 的授权`}
                      className="mt-0.5 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* ── 两个超时 ───────────────────────────────────────────────────── */}
      <div className="rounded-lg border border-border p-4">
        <div className="flex items-start gap-2.5">
          <Gauge className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
          <div className="min-w-0 flex-1 space-y-4">
            <div>
              <div className="text-[13px] font-medium text-foreground">本机确认框等待时间</div>
              <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
                越界确认与「命令无法校验」确认的倒计时。到点按「拒绝」处理，命令不会执行。
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Input
                  value={timeoutDraft}
                  onChange={(e) => setTimeoutDraft(e.target.value.replace(/[^\d]/g, ''))}
                  disabled={savingTimeout}
                  inputMode="numeric"
                  className="w-24"
                  aria-label="确认框等待时间（秒）"
                />
                <span className="text-[12px] text-muted-foreground">秒</span>
                <span className="text-[11px] text-muted-foreground/70">
                  （{status.minConfirmTimeoutSec}–{status.maxConfirmTimeoutSec}，超出会被自动收敛）
                </span>
                <Button
                  size="sm"
                  onClick={() => void saveTimeout()}
                  disabled={savingTimeout || !timeoutDirty}
                >
                  {savingTimeout ? <Spinner size="sm" /> : null}
                  保存
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={savingTimeout || status.confirmTimeoutSec === 120}
                  onClick={() => void restoreDefaultTimeout()}
                >
                  <RotateCcw className="mr-1 h-3 w-3" />
                  恢复默认
                </Button>
              </div>
            </div>

            <div className="border-t border-border/70 pt-3">
              <div className="text-[13px] font-medium text-foreground">后端审批等待时间</div>
              <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
                审批卡（命令 / 删除 / MCP 调用的「需要你的授权」）在对话里最多等待{' '}
                <span className="font-medium text-foreground">
                  {backendTimeoutSec != null ? `${backendTimeoutSec} 秒` : '由服务端配置'}
                </span>
                ，超时由服务端自动拒绝。这个值由服务端下发（不是客户端写死的），只能显示、
                不能修改 —— 上面那个秒数管不到它。
              </p>
            </div>
          </div>
        </div>
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        说明：文件访问是本地边界（主进程强制）；工具审批与自动批准规则影响后端的审批卡。
        任何「放宽」都会弹出系统级确认，取消即不生效。
      </p>
    </div>
  )
}
