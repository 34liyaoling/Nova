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

  const removeRule = async (tool: string, commandPrefix?: string): Promise<void> => {
    try {
      const res = await window.nova.removeSandboxRule(tool, commandPrefix)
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

      {/* ── 自动批准规则 ─────────────────────────────────────────────────
          规则只从授权卡上的「不再审核」产生，所以没有规则时这里**什么都不渲染**。
          一块永远空白、只有两段说明的卡片，放再多文字也没有信息量——
          空状态直接消失，比"告诉用户这里为什么是空的"更干净。 */}
      {status.rules.length > 0 ? (
        <div className="rounded-lg border border-border p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="h-4 w-4 shrink-0 text-foreground" />
              <div className="text-[13px] font-medium text-foreground">自动批准规则</div>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void clearRules()}>
              清空
            </Button>
          </div>
          <ul className="mt-3 space-y-1.5">
            {status.rules.map((r) => (
              <li
                key={`${r.tool}|${r.commandPrefix ?? ''}`}
                className="flex items-center gap-2 rounded-lg border border-border/70 px-3 py-2"
              >
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-foreground">
                  {r.commandPrefix ? `${r.tool}（${r.commandPrefix}）` : r.tool}
                </span>
                <Badge variant={r.action === 'allow' ? 'default' : 'error'}>
                  {r.action === 'allow'
                    ? r.commandPrefix
                      ? '免审批 · 命令前缀'
                      : '免审批'
                    : '始终询问'}
                </Badge>
                <button
                  type="button"
                  onClick={() => void removeRule(r.tool, r.commandPrefix)}
                  aria-label={`删除规则 ${r.tool}${r.commandPrefix ? `（${r.commandPrefix}）` : ''}`}
                  className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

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
              你在越界确认里点过「允许」的<strong className="font-medium text-foreground">目录</strong>。
              授权按操作类型记录：允许过读取，不代表也能写入。切换到「只读」或更换工作目录会清空这里的记录。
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
