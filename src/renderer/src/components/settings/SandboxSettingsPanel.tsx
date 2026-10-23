import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { Button, Input, SectionLabel, Spinner, showToast } from '@/components/ui'

/**
 * 设置 →「权限与确认」。
 *
 * 目前只放一项：越界 / 静态不可校验命令的**确认框等待时长**。
 * 之前这个值硬编码 120 秒，对「看到就点」的人太长、对「在开会」的人又太短，
 * 只能交给用户自己定。范围由主进程 clamp（10–600 秒），这里只做提示与回显。
 */
export function SandboxSettingsPanel(): JSX.Element {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  /** 输入框里的草稿值（字符串）：允许用户先清空再输入，不必边打边校验。 */
  const [draft, setDraft] = useState('')
  const [limits, setLimits] = useState({ min: 10, max: 600 })
  /** 主进程当前生效值：保存后回显它，而不是用户输入的原始串。 */
  const [effective, setEffective] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const api = window.nova
      if (!api?.getSandboxSettings) {
        setLoading(false)
        return
      }
      try {
        const s = await api.getSandboxSettings()
        if (cancelled) return
        setDraft(String(s.confirmTimeoutSec))
        setEffective(s.confirmTimeoutSec)
        setLimits({ min: s.minConfirmTimeoutSec, max: s.maxConfirmTimeoutSec })
      } catch {
        // 读取失败不阻塞面板：保持默认显示，用户可以照样保存
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const save = async (): Promise<void> => {
    const n = Number(draft)
    if (!Number.isFinite(n) || n <= 0) {
      showToast('error', '请输入有效的秒数')
      return
    }
    setSaving(true)
    try {
      const res = await window.nova.setSandboxSettings({ confirmTimeoutSec: n })
      // 回显主进程 clamp 之后的值：用户填 5000 时应看到它被收敛到 600
      setEffective(res.confirmTimeoutSec)
      setDraft(String(res.confirmTimeoutSec))
      showToast('success', `已保存：确认框等待 ${res.confirmTimeoutSec} 秒`)
    } catch {
      showToast('error', '保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  const dirty = effective != null && draft !== '' && Number(draft) !== effective

  return (
    <div className="space-y-5">
      <SectionLabel>权限与确认</SectionLabel>

      <div className="rounded-lg border border-border p-4">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-foreground">确认框等待时间</div>
            <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
              AI 要访问工作目录之外、或执行无法静态校验的命令时，会弹框请你确认。
              超过这个时间没有操作，按「取消」处理，命令不会执行。
            </p>

            <div className="mt-3 flex items-center gap-2">
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value.replace(/[^\d]/g, ''))}
                disabled={loading || saving}
                inputMode="numeric"
                className="w-24"
                aria-label="确认框等待时间（秒）"
              />
              <span className="text-[12px] text-muted-foreground">秒</span>
              <span className="text-[11px] text-muted-foreground/70">
                （{limits.min}–{limits.max}，超出会被自动收敛）
              </span>
            </div>

            <div className="mt-3 flex items-center gap-2">
              <Button size="sm" onClick={() => void save()} disabled={loading || saving || !dirty}>
                {saving ? <Spinner size="sm" /> : null}
                保存
              </Button>
              {effective != null ? (
                <span className="text-[11px] text-muted-foreground">
                  当前生效：{effective} 秒
                </span>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        说明：工作目录之外的访问会弹窗询问（同意后本次会话不再重复问）；「只读」权限档位下则一律拒绝。
      </p>
    </div>
  )
}
