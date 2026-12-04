import { useRunStore } from '@/stores/runStore'
import { useEffect, useState } from 'react'
import { Download, X } from 'lucide-react'
import { useUpdateStore } from '@/stores/updateStore'
import { useChatStore, type StreamingStatus } from '@/stores/chatStore'

/**
 * 更新提示条（侧栏底部、用户菜单上方）。
 *
 * 形态参照主流客户端：一条紧凑横条 —— 左边「新版本 x.y.z」，右边一个高对比按钮。
 * 放这里而不是浮层：不遮挡内容、不打断操作，侧栏底部本来就是「常驻但低频」的区域。
 *
 * 职责边界（三块严格分开，不要互相重复）：
 *   - 策略/下载/验签/安装 = 主进程 `updater.ts`，本组件只调 IPC
 *   - 强制更新（`mandatory`）= `MandatoryUpdateOverlay` 全屏遮罩接管，本组件不渲染
 *   - 手动检查/详细错误文案 = `UpdateSettingsPanel` 设置页
 *
 * 按钮文案随相位走，因为「重启更新」只对已下载完成的状态成立：
 *   available → 「更新」  downloading → 「45%」  downloaded → 「重启更新」  error → 「重试」
 * 把 available 也写成「重启更新」会误导用户以为包已经在本地了。
 */

/**
 * 视为「任务进行中」的流式状态。
 * idle/done/error/cancelled 是静止态；cancelling 仍算进行中（收尾未完成）。
 * 注意必须用 StreamingStatus 的真实枚举，`runs[x].status` 不是 running/queued。
 */
const ACTIVE_RUN_STATUSES: ReadonlySet<StreamingStatus> = new Set<StreamingStatus>([
  'streaming',
  'awaiting_tool',
  'awaiting_approval',
  'cancelling'
])

/** 是否有会话正在执行任务：下载完成后据此决定能否自动重启。 */
function useHasActiveRun(): boolean {
  return useRunStore((s) =>
    Object.values(s.runs).some((r) => ACTIVE_RUN_STATUSES.has(r.status))
  )
}

/**
 * 下载完成后自动重启的等待时长。
 * 进度条刚满就 quitAndInstall 太突兀，留一点时间让用户看到「已完成」这一帧。
 */
const AUTO_INSTALL_DELAY_MS = 1500

export function UpdateNotification(): JSX.Element | null {
  const status = useUpdateStore((s) => s.status)
  const download = useUpdateStore((s) => s.download)
  const install = useUpdateStore((s) => s.install)
  const clearError = useUpdateStore((s) => s.clearError)
  const hasActiveRun = useHasActiveRun()

  /**
   * 用户是否主动点过更新。
   * 只有主动更新失败才提示——后台自动检查失败由主进程退避重试，不该常驻一条错误。
   */
  const [userInitiated, setUserInitiated] = useState(false)

  /**
   * 本次会话内「关闭横幅」的本地标记（× 按钮）。
   *
   * <p>只把卡片藏到本次会话结束，重新打开应用仍会提醒——这是「稍后提醒」语义，
   * 绝不等于「忽略此版本」。永久忽略是设置页的显式动作，二者不可混淆（此前 × 直接
   * 调 dismiss 写了 ignoredVersion，导致用户点一次就再也看不见该版本，且界面谎报已是最新）。</p>
   */
  const [cardHidden, setCardHidden] = useState(false)
  useEffect(() => {
    // 离开 available 相位（下载 / 安装 / 失败）后复位，避免后续该版本再次 available 时被旧标记压住
    if (status.phase !== 'available') setCardHidden(false)
  }, [status.phase])

  /**
   * downloading 相位不带 version，用 state 记住上一个已知版本。
   * 必须是 state 而不是 ref：组件首帧时 status 往往已是 available
   * （App 挂载即 getStatus 对齐快照），ref 变更不触发重渲染，版本号会一直空着。
   */
  const [rememberedVersion, setRememberedVersion] = useState('')
  useEffect(() => {
    if (status.phase === 'available' || status.phase === 'downloaded') {
      setRememberedVersion(status.version)
    }
  }, [status])

  // 下载完成 → 无任务在跑就自动重启完成安装；有任务则等任务结束（依赖变化后重跑）
  useEffect(() => {
    if (status.phase !== 'downloaded' || status.mandatory) return
    if (hasActiveRun) return
    const timer = setTimeout(() => void install(), AUTO_INSTALL_DELAY_MS)
    return () => clearTimeout(timer)
  }, [status, hasActiveRun, install])

  // ── 可见性：强制更新交给全屏遮罩，其余静止态不占位 ──────────────────────
  // ignored 版本已被用户「忽略」：压住侧栏卡片（设置页仍如实展示并可恢复），不在此弹。
  const isAvailable = status.phase === 'available' && !status.mandatory && !status.ignored
  const isDownloading = status.phase === 'downloading'
  const isDownloaded = status.phase === 'downloaded' && !status.mandatory
  const isFailed = status.phase === 'error' && userInitiated

  if (!isAvailable && !isDownloading && !isDownloaded && !isFailed) return null
  // 会话内已点 ×：藏起卡片（稍后提醒语义），不影响设置页的更新入口
  if (isAvailable && cardHidden) return null

  const version =
    status.phase === 'available' || status.phase === 'downloaded'
      ? status.version
      : rememberedVersion

  /**
   * 有可用更新：渲染成**卡片**而不是 12px 横条。
   *
   * <p>这是「整个生命周期只出现一次、且需要用户做决定」的提示，横条太轻 ——
   * 侧栏底部本来就有用户菜单和会话列表，一条窄条很容易被当成装饰略过。
   * 卡片带版本对比（当前 → 最新）与更新说明摘要，用户不必再去设置页确认。</p>
   */
  if (isAvailable && status.phase === 'available') {
    const current = status.currentVersion
    return (
      <div className="mb-1.5 rounded-lg border border-primary/30 bg-primary/[0.06] p-2.5 shadow-elevation-1">
        <div className="flex items-start gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Download className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[12px] font-medium leading-tight text-foreground">
              发现新版本 {version}
            </div>
            <div className="mt-0.5 text-[11px] leading-tight text-muted-foreground">
              {current ? `当前 ${current} → 最新 ${version}` : '更新后获得最新功能与修复'}
            </div>
          </div>
          <button
            type="button"
            aria-label="忽略此版本"
            title="忽略此版本（可在设置 → 软件更新里重新检查）"
            onClick={() => setCardHidden(true)}
            className="-mr-1 -mt-1 shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {status.notes ? (
          <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
            {status.notes}
          </p>
        ) : null}

        <button
          type="button"
          onClick={() => {
            setUserInitiated(true)
            void download()
          }}
          className="mt-2 w-full rounded-md bg-foreground py-1.5 text-[12px] font-medium text-background transition-opacity duration-fast ease-standard hover:opacity-90"
        >
          立即更新
        </button>
      </div>
    )
  }

  /** 失败提示的关闭出口（右侧 ×）：清本地「主动更新」标记 + 把主进程的 error 收敛回 idle。 */
  const closeFailed = (): void => {
    setUserInitiated(false)
    void clearError()
  }

  /**
   * 主按钮的文案与行为（按相位切换，见文件头注释）。
   *
   * `available` 已在上面单独渲染成卡片，这里只处理下载中 / 已下载 / 失败。
   */
  const action = ((): { label: string; onClick: () => void; disabled: boolean } => {
    if (isDownloading) {
      return { label: `${Math.round(status.percent)}%`, disabled: true, onClick: () => {} }
    }
    if (isDownloaded) {
      return { label: '重启更新', disabled: false, onClick: () => void install() }
    }
    if (status.phase === 'error') {
      // 失败态主按钮恒为「重试」：`manualDownload` 接受 error 相位，会重新走一遍
      // 下载 + 验签，所以即使是 retriable:false 也有实际意义（磁盘不足预检、
      // 重新拉包重验签都可能成功）。关闭走右侧的 ×，不占用主按钮。
      // retriable 只用于文案提示「这次可能得手动下载」，不再决定有没有出口。
      return {
        label: '重试',
        disabled: false,
        onClick: () => {
          setUserInitiated(true)
          void download()
        }
      }
    }
    return { label: '重试', disabled: true, onClick: () => {} }
  })()

  const caption = isDownloading
    ? `下载中 ${Math.round(status.percent)}%`
    : isFailed
      ? '更新失败'
      : `新版本 ${version}`

  /**
   * 横条放不下更新说明（notes），挂到悬停提示里，信息不丢。
   * 失败态同理附上主进程给的 message —— 用户至少要知道为什么失败，
   * 不可重试时再补一句该往哪走；完整说明仍可去设置 → 软件更新。
   */
  const tooltip =
    status.phase === 'error'
      ? [
          caption,
          status.message,
          status.retriable ? '' : '这次不会自动重试。可点「重试」再试一次；若持续失败，请到官网手动下载。'
        ]
          .filter(Boolean)
          .join('\n\n')
      : status.phase === 'available' && status.notes
        ? `${caption}\n\n${status.notes}`
        : caption

  return (
    <div className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2 shadow-elevation-1">
      <span className="min-w-0 truncate text-[12px] font-medium text-foreground" title={tooltip}>
        {caption}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={action.onClick}
          disabled={action.disabled}
          className="shrink-0 rounded-md bg-foreground px-2.5 py-1 text-[12px] font-medium text-background transition-opacity duration-fast ease-standard hover:opacity-90 disabled:cursor-default disabled:opacity-50"
        >
          {action.label}
        </button>
        {/* 失败态才需要显式关闭：error 是终态，若没有任何关闭入口，
            这条提示就会永久占据侧栏底部（用户既修不好也关不掉）。
            关闭只走这里，主按钮始终留给「重试」。 */}
        {isFailed ? (
          <button
            type="button"
            onClick={closeFailed}
            aria-label="关闭更新提示"
            title="关闭提示"
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  )
}
