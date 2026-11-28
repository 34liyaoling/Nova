import { useEffect, useState } from 'react'
import { CheckCircle2, Download, RefreshCw } from 'lucide-react'
import { Button, Spinner, showToast } from '@/components/ui'
import { useUpdateStore } from '@/stores/updateStore'
import {
  SettingsBlock,
  SettingsCard,
  SettingsPage,
  SettingsRow
} from '@/components/settings/SettingsPrimitives'
import type { UpdateStatus } from '@shared/update'

// ──────────────────────────────────────────────────────────────────────────
// 格式化辅助
// ──────────────────────────────────────────────────────────────────────────

/** 字节 → MB（一位小数；0/未知显示 —）。 */
function fmtMB(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '—'
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** 错误信息的用户友好化：sha512 失败/断网等常见错误给出可读文案（设计 §9 失败路径）。 */
function friendlyError(message: string): string {
  if (message.includes('sha512') || message.includes('checksum')) {
    return '更新包校验失败（文件可能损坏或被缓存污染），请稍后重试。'
  }
  if (message.includes('ERR_INTERNET_DISCONNECTED') || message.includes('ENOTFOUND')) {
    return '网络不可用，请检查网络连接后重试。'
  }
  if (message.includes('ERR_CONNECTION_TIMED_OUT') || message.includes('ETIMEDOUT')) {
    return '连接更新服务器超时，请稍后重试。'
  }
  return message
}

// ──────────────────────────────────────────────────────────────────────────
// 下载进度条（无现成组件：轨道 + 填充两层 div）
// ──────────────────────────────────────────────────────────────────────────

function ProgressBar({ percent }: { percent: number }): JSX.Element {
  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(percent)}
      aria-valuemin={0}
      aria-valuemax={100}
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
    >
      <div
        className="h-full rounded-full bg-foreground/80 transition-[width] duration-standard ease-standard"
        style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
      />
    </div>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// 状态行：按 UpdateStatus 相位渲染对应操作区
// ──────────────────────────────────────────────────────────────────────────

function StatusBody({ status, appVersion }: { status: UpdateStatus; appVersion: string }) {
  const { check, download, install, dismiss, unignore } = useUpdateStore()
  const [checking, setChecking] = useState(false)

  const manualCheck = (): void => {
    if (checking) return
    setChecking(true)
    // 检查结算（成功/失败/无更新）后必须复位：否则停在 error 相位时
    // 「重试」按钮会被永久禁用。
    void Promise.resolve(check()).finally(() => setChecking(false))
  }

  switch (status.phase) {
    case 'checking':
      return (
        <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <Spinner size="sm" />
          <span>正在检查更新…</span>
        </div>
      )

    case 'up-to-date':
      return (
        <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          <span>已是最新版本</span>
        </div>
      )

    case 'available': {
      if (status.ignored) {
        // 已忽略该版本：如实告知「有新版本」而非谎报已是最新，并提供恢复/更新出口，
        // 避免把用户锁死在旧版本（修复：此前忽略会显示「已是最新版本 + 当前版本」）。
        return (
          <div className="space-y-3">
            <div className="text-[13px]">
              新版本 <span className="font-medium text-foreground">{status.version}</span>
              <span className="text-muted-foreground">（当前 {appVersion}）已忽略</span>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => void download()}>
                <Download className="h-3.5 w-3.5" />
                立即更新
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void unignore()}
              >
                恢复提醒
              </Button>
            </div>
          </div>
        )
      }
      if (status.mandatory) {
        // 强制更新：全屏遮罩已接管（MandatoryUpdateOverlay），这里只给一行说明
        return (
          <div className="text-[13px] text-muted-foreground">
            检测到必需更新（{status.version}），请在更新遮罩中完成安装。
          </div>
        )
      }
      return (
        <div className="space-y-3">
          <div className="text-[13px]">
            发现新版本 <span className="font-medium text-foreground">{status.version}</span>
            <span className="text-muted-foreground">（当前 {appVersion}）</span>
          </div>
          {status.notes && (
            <p className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded-lg bg-muted/60 p-3 text-[12px] leading-relaxed text-muted-foreground">
              {status.notes}
            </p>
          )}
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => void download()}>
              <Download className="h-3.5 w-3.5" />
              立即更新
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void dismiss(status.version)
                showToast('info', `已忽略 ${status.version}，该版本不再提示`)
              }}
            >
              忽略此版本
            </Button>
          </div>
        </div>
      )
    }

    case 'downloading':
      return (
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[12px] text-muted-foreground">
            <span>正在下载更新…</span>
            <span>
              {fmtMB(status.transferred)} / {fmtMB(status.total)}（{Math.round(status.percent)}
              %）
            </span>
          </div>
          <ProgressBar percent={status.percent} />
        </div>
      )

    case 'downloaded':
      return (
        <div className="space-y-3">
          <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            <span>更新已就绪（{status.version}），重启后生效</span>
          </div>
          <Button size="sm" onClick={() => void install()}>
            <RefreshCw className="h-3.5 w-3.5" />
            立即安装并重启
          </Button>
        </div>
      )

    case 'error':
      return (
        <div className="space-y-3">
          <p className="text-[13px] text-red-600 dark:text-red-400">{friendlyError(status.message)}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={manualCheck}
            disabled={checking}
          >
            {checking ? <Spinner size="sm" /> : <RefreshCw className="h-3.5 w-3.5" />}
            重试
          </Button>
        </div>
      )

    case 'idle':
    default:
      // 检查入口在上一行（版本行右侧）已经有一个，这里只补一句状态说明，
      // 不再放第二个「检查更新」按钮 —— 同一块卡片里两个同名按钮会让人犹豫点哪个。
      return (
        <p className="text-[11.5px] leading-relaxed text-muted-foreground">
          尚未手动检查。
        </p>
      )
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 设置页面板
// ──────────────────────────────────────────────────────────────────────────

/** 设置 →「软件更新」：当前版本、检查/下载/安装操作与进度。 */
export function UpdateSettingsPanel(): JSX.Element {
  const status = useUpdateStore((s) => s.status)
  const init = useUpdateStore((s) => s.init)
  const [appVersion, setAppVersion] = useState('')

  useEffect(() => {
    init()
    void window.nova?.app?.getVersion().then(setAppVersion)
    // init 幂等（store 内部防重），effect 只在挂载时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <SettingsPage
      eyebrow="应用"
      title="软件更新"
      description="启动时自动检查；下载后会校验签名。"
    >
      <SettingsCard title="版本">
        <SettingsRow
          label="Nova 桌面端"
          hint={
            <>
              当前版本{' '}
              <span className="font-mono tabular-nums text-foreground/80">
                {appVersion || '…'}
              </span>
              {status.phase === 'checking' ? ' · 正在检查' : ''}
            </>
          }
        >
          {/* 空闲/最新态右上角给检查入口；其余相位的操作都在下面这一行里（避免重复） */}
          {status.phase === 'idle' || status.phase === 'up-to-date' ? (
            <StatusCheckButton />
          ) : null}
        </SettingsRow>
        <SettingsBlock>
          <StatusBody status={status} appVersion={appVersion} />
        </SettingsBlock>
      </SettingsCard>
    </SettingsPage>
  )
}

/** 空闲/最新态右上角的检查按钮（检查中禁用，状态由状态机驱动）。 */
function StatusCheckButton(): JSX.Element {
  const check = useUpdateStore((s) => s.check)
  const busy = useUpdateStore((s) => s.status.phase === 'checking')
  return (
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void check()}>
      {busy ? <Spinner size="sm" /> : <RefreshCw className="h-3.5 w-3.5" />}
      检查更新
    </Button>
  )
}
