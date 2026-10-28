import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ShieldCheck, Trash2 } from 'lucide-react'
import { Badge, Button, Spinner, showToast } from '@/components/ui'
import type { Decision, DecisionOpKind } from '@shared/types'

/**
 * 设置 →「权限」→「我的授权」。
 *
 * <h3>为什么是一张合并的表</h3>
 * 改造前这里是两个抽屉：「自动批准规则」和「已记住的授权」。两个列表都对，
 * 但合起来仍然回答不了用户唯一关心的那个问题 —— <b>「我刚才同意过，下次还问不问」</b>。
 * 因为它取决于「哪一类记忆命中了这条动作」，而类别被拆在了两个盒子里。
 *
 * <p>现在四类记忆（目录授权 / 规则 / 命令首词 / 会话级目标确认）都在同一个决策库里，
 * 所以能一次列全，并且每条都能标出<b>作用对象</b>和<b>有效多久</b>这两件决定答案的事。</p>
 *
 * <p>顺带补上一个一直不可见的类别：静态不可校验目标的会话确认（`%APPDATA%\x` 那种）。
 * 它以前只存在内存 Set 里，界面上无处可查、也无法撤销 —— 用户点过「确认」之后
 * 只能等重启。</p>
 */

const KIND_OP_LABEL: Record<DecisionOpKind, string> = {
  read: '读取',
  write: '写入',
  command: '命令'
}

/** 单条决策的"作用对象"文案：用户能说出口的那个概念，不是内部字段名。 */
function subjectOf(d: Decision): { title: string; hint: string } {
  switch (d.kind) {
    case 'command':
      return { title: `「${d.verb ?? ''}」开头的命令`, hint: '命令首词' }
    case 'tool':
      return { title: d.tool ?? '', hint: '工具名（支持尾部通配）' }
    case 'path':
      return { title: d.root ?? '', hint: '目录' }
    case 'target':
      return { title: d.target ?? '', hint: '无法静态校验的目标' }
  }
}

/** 决策结果的文案：说清"会不会再被问"，而不是 allow/deny。 */
function effectOf(d: Decision): { label: string; variant: 'default' | 'error' } {
  if (d.action === 'deny') return { label: '每次都问', variant: 'error' }
  if (d.kind === 'command') return { label: '这类命令不再问', variant: 'default' }
  if (d.kind === 'path') return { label: '这个目录不再问', variant: 'default' }
  if (d.kind === 'target') return { label: '这个目标已确认', variant: 'default' }
  return { label: '不再问', variant: 'default' }
}

function formatTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`
}

export function GrantedAuthorizations(): JSX.Element {
  const [decisions, setDecisions] = useState<Decision[]>([])
  /** 已信任的 MCP 服务：它们的只读工具免问，依据是服务自报的注解。 */
  const [trustedServers, setTrustedServers] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    const api = window.nova
    if (!api?.listSandboxDecisions) {
      setError('当前环境不支持查看授权（非桌面端）')
      setLoading(false)
      return
    }
    try {
      const res = await api.listSandboxDecisions()
      setDecisions(res.decisions ?? [])
      setTrustedServers(res.trustedMcpServers ?? [])
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取授权记录失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const remove = useCallback(async (id: string): Promise<void> => {
    setRemoving(id)
    try {
      const res = await window.nova.removeSandboxDecision(id)
      setDecisions(res.decisions ?? [])
      setTrustedServers(res.trustedMcpServers ?? [])
      if (!res.ok) showToast('info', '这条记录已经不在了')
    } catch {
      showToast('error', '撤销失败，请重试')
    } finally {
      setRemoving(null)
    }
  }, [])

  /** 取消某台 MCP 服务的信任：收回采信，只读工具会重新逐次询问（收紧，无需确认）。 */
  const untrust = useCallback(async (server: string): Promise<void> => {
    try {
      const res = await window.nova.setSandboxMcpTrust(server, false)
      if (res?.ok) {
        setTrustedServers(res.status.trustedMcpServers ?? [])
        showToast('success', `已取消信任「${server}」`)
      }
    } catch {
      showToast('error', '取消信任失败，请重试')
    }
  }, [])

  /**
   * 排序：**永久影响**的排前面 —— 它们才是用户下次真的要面对的规则；
   * 本次运行的记录（关掉就没了）放后面，避免它把长期授权挤下去。
   */
  const sorted = useMemo(() => {
    const weight = (d: Decision): number => (d.scope === 'persist' ? 0 : 1)
    return decisions
      .slice()
      .sort((a, b) => weight(a) - weight(b) || (a.createdAt < b.createdAt ? 1 : -1))
  }, [decisions])

  const persistentCount = sorted.filter((d) => d.scope === 'persist').length
  const sessionCount = sorted.length - persistentCount

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <Spinner size="sm" />
        正在读取授权记录…
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-border p-4">
      <div className="flex items-start gap-2.5">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-foreground">我的授权</div>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            你点过的「允许」被记成了下面这些规则。<strong className="font-medium text-foreground">命中规则的动作不再打扰你，没命中的仍按上面「工具审批」的档位处理</strong>
            —— 这就是「为什么这次没问」和「下次会不会问」的答案。
          </p>

          {error ? (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
              <div className="min-w-0 flex-1">
                <p className="text-[12px] text-foreground">{error}</p>
                <Button size="sm" variant="ghost" className="mt-1" onClick={() => void load()}>
                  重试
                </Button>
              </div>
            </div>
          ) : null}

          {!error && sorted.length === 0 && trustedServers.length === 0 ? (
            <p className="mt-3 rounded-lg bg-muted/50 px-3 py-2 text-[12px] text-muted-foreground">
              还没有任何授权记录。你在审批卡上点「允许 / 本轮内允许 / 不再审核」、或在越界与
              「命令无法校验」确认框里点「允许」之后，对应规则会出现在这里。
            </p>
          ) : null}

          {sorted.length > 0 ? (
            <>
              <p className="mt-2 text-[11px] text-muted-foreground/80">
                共 {sorted.length} 条：永久 {persistentCount} 条
                {sessionCount > 0 ? `，本次运行 ${sessionCount} 条` : ''}
              </p>
              <ul className="mt-2 space-y-1.5">
                {sorted.map((d) => {
                  const subject = subjectOf(d)
                  const effect = effectOf(d)
                  const busy = removing === d.id
                  return (
                    <li
                      key={d.id}
                      className="flex items-start gap-2 rounded-lg border border-border/70 px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[12px] text-foreground">
                          {subject.title}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <Badge variant={effect.variant}>{effect.label}</Badge>
                          {d.kind === 'path' && d.kinds?.length ? (
                            d.kinds.map((k) => (
                              <Badge key={k} variant="default">
                                {KIND_OP_LABEL[k]}
                              </Badge>
                            ))
                          ) : (
                            <span className="text-[11px] text-muted-foreground">{subject.hint}</span>
                          )}
                          <Badge variant="default">
                            {d.scope === 'persist' ? '永久' : '本次运行'}
                          </Badge>
                          <span className="text-[11px] text-muted-foreground/70">
                            {formatTime(d.createdAt)}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void remove(d.id)}
                        aria-label={`撤销 ${subject.title}`}
                        className="mt-0.5 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                      >
                        {busy ? <Spinner size="sm" /> : <Trash2 className="h-3.5 w-3.5" />}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </>
          ) : null}

          {trustedServers.length > 0 ? (
            <div className="mt-3 rounded-lg border border-border/70 p-3">
              <div className="text-[12px] font-medium text-foreground">已信任的 MCP 服务</div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                这些服务自己声明「只读」的工具不再逐次询问 —— 依据是<strong className="font-medium text-foreground">服务自报的注解</strong>。
                取消信任后，它们会全部回到逐次询问。
              </p>
              <ul className="mt-2 space-y-1.5">
                {trustedServers.map((server) => (
                  <li
                    key={server}
                    className="flex items-center gap-2 rounded-lg border border-border/70 px-3 py-2"
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-foreground">
                      {server}
                    </span>
                    <Badge variant="default">只读工具免问</Badge>
                    <Button size="sm" variant="ghost" onClick={() => void untrust(server)}>
                      取消信任
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
