import { useEffect, useState } from 'react'
import { Download } from 'lucide-react'
import { Button } from '@/components/ui'
import { useUpdateStore } from '@/stores/updateStore'
import type { UpdateStatus } from '@shared/update'

// ──────────────────────────────────────────────────────────────────────────
// 强制更新遮罩（设计 §4.4）
//
// 触发条件：mandatory && phase ∈ {available, downloading, downloaded}。
// 不可关闭：无 onClose、无跳过 —— minVersion 之下的版本不允许继续使用。
// 主进程在判定 mandatory 时已自动开始下载，这里只负责呈现与最后一步安装。
//
// 会话宽限（§4.4）：不与用户抢进度 —— 流式回复可继续读完，遮罩只挡新输入；
// 真正的中断点只有 quitAndInstall 一次，且由用户点击或 3s 倒计时触发。
// ──────────────────────────────────────────────────────────────────────────

const ACTIVATED_PHASES = new Set<UpdateStatus['phase']>([
  'available',
  'downloading',
  'downloaded',
  'error'
])

/** 下载就绪后自动安装的倒计时（秒）——给用户看清「即将重启」的告知窗口。 */
const AUTO_INSTALL_COUNTDOWN = 3

function fmtMB(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '—'
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function MandatoryUpdateOverlay(): JSX.Element | null {
  const status = useUpdateStore((s) => s.status)
  const install = useUpdateStore((s) => s.install)
  const download = useUpdateStore((s) => s.download)
  // mandatory 只在 available/downloaded 相位的类型里存在；一旦判定为强制，
  // 后续 downloading/error 相位也要保持遮罩 —— 在 available 时锁定标志。
  const [mandatoryLocked, setMandatoryLocked] = useState(false)
  const [countdown, setCountdown] = useState<number | null>(null)
  /**
   * 不可重试的失败（例如安装包签名校验不通过）必须允许用户退出遮罩。
   * 强制的目的是「逼用户升级」，不是「把用户关在一个装不上的版本里」：
   * 更新包被丢弃后重试也装不上，继续遮罩只会让应用彻底不可用。
   */
  const [bypass, setBypass] = useState(false)

  useEffect(() => {
    if (status.phase === 'available') setMandatoryLocked(status.mandatory)
  }, [status])

  const active = mandatoryLocked && !bypass && ACTIVATED_PHASES.has(status.phase)

  // downloaded → 倒计时自动安装；期间可点「立即安装」提前
  useEffect(() => {
    if (!active || status.phase !== 'downloaded') {
      setCountdown(null)
      return
    }
    let left = AUTO_INSTALL_COUNTDOWN
    setCountdown(left)
    const timer = setInterval(() => {
      left -= 1
      if (left <= 0) {
        clearInterval(timer)
        void install()
      } else {
        setCountdown(left)
      }
    }, 1000)
    return () => clearInterval(timer)
    // install 来自 store（稳定引用）；active/phase 决定启停
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, status.phase])

  if (!active) return null

  const version = status.phase === 'available' || status.phase === 'downloaded' ? status.version : ''

  return (
    // 不透明全屏：完全接管（z 高于 Toast 与 Modal 的常规层级）
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-background text-foreground">
      <div className="w-full max-w-md space-y-6 p-8">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-full bg-foreground/5">
            <Download className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-[15px] font-medium">Nova 需要更新</h1>
            <p className="text-[12px] text-muted-foreground">
              {version && (
                <>
                  必需版本 <span className="font-medium text-foreground">{version}</span> ·{' '}
                </>
              )}
              更新完成后才能继续使用
            </p>
          </div>
        </div>

        {status.phase === 'available' && (
          <p className="text-[13px] text-muted-foreground">正在准备下载更新包…</p>
        )}

        {status.phase === 'downloading' && (
          <div className="space-y-2">
            <div
              role="progressbar"
              aria-valuenow={Math.round(status.percent)}
              aria-valuemin={0}
              aria-valuemax={100}
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full bg-foreground/80 transition-[width] duration-standard ease-standard"
                style={{ width: `${Math.min(100, Math.max(0, status.percent))}%` }}
              />
            </div>
            <div className="flex justify-between text-[12px] text-muted-foreground">
              <span>正在下载更新包…</span>
              <span>
                {fmtMB(status.transferred)} / {fmtMB(status.total)}（
                {Math.round(status.percent)}%）
              </span>
            </div>
            {/* 会话宽限提示：流式回复可读完，不要强杀窗口（§4.4） */}
            <p className="text-[11px] text-muted-foreground">
              正在生成的回复不受影响；请勿在此期间关闭窗口，以免安装中断。
            </p>
          </div>
        )}

        {status.phase === 'downloaded' && (
          <div className="space-y-3">
            <p className="text-[13px] text-muted-foreground">
              下载完成，{countdown !== null && countdown > 0 ? (
                <>{countdown} 秒后自动安装并重启…</>
              ) : (
                <>正在安装并重启…</>
              )}
            </p>
            <Button size="sm" onClick={() => void install()}>
              立即安装
            </Button>
          </div>
        )}

        {status.phase === 'error' && (
          <div className="space-y-3">
            <p className="text-[13px] text-red-600 dark:text-red-400">
              {status.retriable ? `下载出错：${status.message}` : `更新无法继续：${status.message}`}
            </p>
            {status.retriable ? (
              // 可重试的失败必须给重试入口。这层遮罩不可关闭，而「自动重试」
              // 只存在于自动检查路径 —— 手动触发的下载失败并不会重试。
              // 只写一句「将自动重试」却没有按钮，用户会永久卡在全屏遮罩里
              // （与侧栏失败提示曾经的问题同源：终端态没有出口）。
              <Button size="sm" onClick={() => void download()}>
                重试下载
              </Button>
            ) : (
              <Button size="sm" onClick={() => setBypass(true)}>
                继续使用当前版本
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
