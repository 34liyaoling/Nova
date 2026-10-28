import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, FolderLock, Gauge, RotateCcw } from 'lucide-react'
import { Badge, Button, Input, SectionLabel, Spinner, showToast } from '@/components/ui'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { GrantedAuthorizations } from './GrantedAuthorizations'
import type { SandboxApprovalPolicy, SandboxFileAccess, SandboxStatus } from '@shared/types'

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
 *   <li><b>我的授权</b>：一张表列出全部生效决策（目录 / 规则 / 命令首词 / 会话级确认），
 *       带作用对象与时效，逐条可撤销 —— 回答「下次还问不问」（见 GrantedAuthorizations）；</li>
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
    desc:
      '只在删除、执行命令、MCP 调用时问你。写文件不弹卡 —— 它的路径写在参数里，' +
      '本地逐个校验，越界时才确认'
  },
  {
    key: 'never',
    label: '全部免确认',
    desc: '不再逐次审批；访问工作目录外时仍会确认'
  }
]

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
              判据是「能不能提前看清它要碰什么」：命令与 MCP 调用无从预判，所以问；
              写文件的路径写在参数里，本地校验就能把关，因此不占一张卡。
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground/70">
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

      {/* ── 我的授权 ─────────────────────────────────────────────────────
          原来是「自动批准规则」+「已记住的授权」两个抽屉。分开列是对的，但合起来
          仍然回答不了用户唯一关心的问题 ——「我刚才同意过，下次还问不问」，
          因为答案藏在"哪一类记忆命中了这条动作"里，而类别被拆在了两个盒子中。
          现在四类记忆同属一个决策库（v5），于是能一张表列全，并标出作用对象与时效。 */}
      <GrantedAuthorizations />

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
