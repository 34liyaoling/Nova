import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Download, ExternalLink, Play, RefreshCw, ShieldAlert } from 'lucide-react'
import { Modal, Spinner, showToast } from '@/components/ui'
import { cn } from '@/utils/cn'
import type { NapcatStatus } from '@shared/types'

/**
 * QQ 一键接入向导。
 *
 * <p>能自动的都自动：下载并校验 NapCat 一键安装器、启动、探测 OneBot、写配置。
 * 只有两件事必须由人做 —— 安装器的 UAC/安装窗口，以及扫码登录。
 * 这两步无法代劳：前者要管理员权限，后者是腾讯账号体系。</p>
 */
export function QqOnboarding({
  isOpen,
  onClose
}: {
  isOpen: boolean
  onClose: () => void
}): JSX.Element {
  const [status, setStatus] = useState<NapcatStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [token, setToken] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)

  const refresh = useCallback(async () => {
    try {
      setStatus(await window.nova.napcat.status())
    } catch {
      // 主进程未就绪时静默，下一轮轮询再试
    }
  }, [])

  useEffect(() => {
    if (!isOpen) return
    void refresh()
    const timer = window.setInterval(() => void refresh(), 2000)
    return () => window.clearInterval(timer)
  }, [isOpen, refresh])

  // NapCat 装好但没在跑时自动拉起来：用户不该为了"启动一个后台服务"再点一次。
  // 只在本向导打开期间尝试一次，避免反复拉起失败实例。
  const autoStarted = useRef(false)
  useEffect(() => {
    if (!isOpen) {
      autoStarted.current = false
      return
    }
    if (!status || autoStarted.current) return
    if (status.shellDir && !status.napcatRunning && !status.installerRunning) {
      autoStarted.current = true
      void window.nova.napcat.start().then(() => refresh())
    }
  }, [isOpen, status, refresh])

  const run = async (key: string, fn: () => Promise<{ ok: boolean; error?: string }>, success: string) => {
    setBusy(key)
    try {
      const res = await fn()
      if (!res.ok) showToast('error', res.error || '操作失败')
      else showToast('success', success)
      await refresh()
    } finally {
      setBusy(null)
    }
  }

  const s = status
  const shellReady = Boolean(s?.shellDir) || Boolean(s?.onebotReady)
  const canFinish = Boolean(s?.pluginInstalled && s?.onebotReady && s?.loggedIn)

  const chip = (ok: boolean, label: string): JSX.Element => (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]',
        ok ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
      )}
    >
      {ok ? <Check className="h-3 w-3" /> : <span className="h-1.5 w-1.5 rounded-full bg-current opacity-40" />}
      {label}
    </span>
  )

  const stepCls = (done: boolean): string =>
    cn(
      'rounded-lg border p-3',
      done ? 'border-border bg-surface-sunken/60' : 'border-border bg-card'
    )

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="接入 QQ（NapCat）" size="lg">
      <div className="space-y-3 text-[13px]">
        <p className="leading-5 text-muted-foreground">
          下载、校验、启动、写配置都由 Nova 完成。真正需要你动手的只有两处：
          <span className="text-foreground"> 首次安装等待下载</span>、
          <span className="text-foreground">用手机扫码登录</span>。
        </p>

        <div className="flex flex-wrap items-center gap-1.5">
          {chip(Boolean(s?.installerReady || s?.shellDir), '安装器')}
          {chip(Boolean(s?.shellDir), 'NapCat')}
          {chip(Boolean(s?.napcatRunning), '运行中')}
          {chip(Boolean(s?.onebotReady), 'OneBot')}
          {chip(Boolean(s?.loggedIn), s?.uin ? `已登录 ${s.uin}` : '登录')}
          {chip(Boolean(s?.pluginInstalled), '插件')}
          <button
            type="button"
            onClick={() => void refresh()}
            className="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className="h-3 w-3" />
            刷新
          </button>
        </div>

        {/* 1. 安装器 */}
        <div className={stepCls(shellReady)}>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="font-medium text-foreground">1. 准备协议端</div>
              <p className="mt-1 text-[12px] leading-5 text-muted-foreground">
                下载官方一键安装器（固定版本，已校验 sha256），并直接在这里启动。
                它会自动部署 QQ 与 NapCat，进度显示在下方，不需要另开窗口。
              </p>
              {s?.systemQqVersion && (
                <p className="mt-1 text-[11px] leading-5 text-muted-foreground/85">
                  检测到本机已装 QQ {s.systemQqVersion}。NapCat 只认与它匹配的 NT 版本，
                  会在自己的目录里另放一份隔离副本（约 300MB），<span className="text-foreground">不会覆盖你日常用的 QQ</span>。
                </p>
              )}
              {!s?.shellDir && (
                <p className="mt-1 text-[11px] leading-5 text-muted-foreground/70">
                  注意：安装器本体 1MB，运行时还会下载约 300MB 的匹配版 QQ，首次安装需要几分钟。
                </p>
              )}
              {s?.shellDir && (
                <p className="mt-1 break-all text-[11px] text-muted-foreground/80">
                  已安装：{s.shellDir}
                </p>
              )}
              {/* 安装器是控制台程序，进度只在 stdout 里。把它搬到这里，否则用户只会看到"没反应"。 */}
              {Boolean(s?.installerOutput?.length) && (
                <pre
                  className={cn(
                    'mt-2 max-h-36 overflow-y-auto whitespace-pre-wrap break-all rounded-md bg-surface-sunken px-2 py-1.5',
                    'font-mono text-[10px] leading-4 text-muted-foreground'
                  )}
                >
                  {s?.installerOutput.slice(-12).join('\n')}
                </pre>
              )}
              {s?.installerRunning && (
                <p className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Spinner size="sm" />
                  安装器运行中（下载 QQ 约 300MB，可能要几分钟），完成后这里会自动变成已安装
                </p>
              )}
              {s?.installerExitCode != null && s.installerExitCode !== 0 && (
                <p className="mt-1 text-[11px] text-red-500">
                  安装器退出码 {s.installerExitCode}，请按上面的输出排查
                </p>
              )}
            </div>
            {!shellReady && (
              <div className="flex shrink-0 flex-col gap-1.5">
                {!s?.installerReady && (
                  <button
                    type="button"
                    disabled={busy === 'download'}
                    onClick={() =>
                      void run('download', () => window.nova.napcat.download(), '安装器已就绪')
                    }
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-foreground px-2.5 text-[11px] font-medium text-background disabled:opacity-60"
                  >
                    {busy === 'download' ? <Spinner size="sm" /> : <Download className="h-3 w-3" />}
                    下载安装器
                  </button>
                )}
                {s?.installerReady && (
                  <button
                    type="button"
                    disabled={Boolean(s?.installerRunning)}
                    onClick={() =>
                      void run('installer', () => window.nova.napcat.runInstaller(), '安装器已启动，进度见下方')
                    }
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-foreground px-2.5 text-[11px] font-medium text-background disabled:opacity-60"
                  >
                    <Play className="h-3 w-3" />
                    {s?.installerRunning ? '安装中…' : '运行安装器'}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* 2. 启动 */}
        <div className={stepCls(Boolean(s?.onebotReady))}>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="font-medium text-foreground">2. 启动 NapCat</div>
              <p className="mt-1 text-[12px] leading-5 text-muted-foreground">
                后台启动（无界面）。第一次启动需要登录，二维码在 WebUI 里。
                {!s?.shellDir && ' 安装完成后这里才可点。'}
              </p>
            </div>
            <button
              type="button"
              disabled={!s?.shellDir || Boolean(s?.napcatRunning) || busy === 'start'}
              onClick={() => void run('start', () => window.nova.napcat.start(), 'NapCat 已启动')}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-[11px] font-medium text-foreground disabled:opacity-50"
            >
              {busy === 'start' ? <Spinner size="sm" /> : <Play className="h-3 w-3" />}
              {s?.napcatRunning ? '已运行' : '启动'}
            </button>
          </div>
        </div>

        {/* 3. 扫码 + 网络配置 */}
        <div className={stepCls(Boolean(s?.loggedIn))}>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-foreground">3. 扫码登录 + 开 OneBot 服务</div>
              {s?.loggedIn ? (
                <p className="mt-1 text-[12px] leading-5 text-muted-foreground">
                  已登录{s?.uin ? `：${s.uin}` : ''}。OneBot 的 HTTP 3000 / WS 3001
                  会在启动前自动写好，登录成功后直接生效；没生效就点「打开 WebUI」
                  在「网络配置」里补一下。
                </p>
              ) : (
                <p className="mt-1 text-[12px] leading-5 text-muted-foreground">
                  用手机 QQ 扫下面的二维码登录（二维码通常两分钟失效，失效后会自动刷新）。
                  登录完成后 OneBot 服务会自动就绪。
                  {s?.napcatRunning ? '' : ' 先完成第 2 步启动。'}
                  {s?.error ? `（当前：${s.error}）` : ''}
                </p>
              )}
              {!s?.loggedIn && !s?.qrDataUrl && s?.napcatRunning && (
                <p className="mt-1 text-[11px] text-muted-foreground/80">
                  二维码还没生成或已过期：点「在浏览器扫码」打开 WebUI 获取最新二维码。
                </p>
              )}
              {!s?.loggedIn && Boolean(s?.napcatOutput?.length) && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground">
                    NapCat 输出（排查用）
                  </summary>
                  <pre className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-all rounded-md bg-surface-sunken px-2 py-1.5 font-mono text-[10px] leading-4 text-muted-foreground">
                    {s?.napcatOutput.slice(-8).join('\n')}
                  </pre>
                </details>
              )}
              {!s?.loggedIn && s?.qrDataUrl && (
                <div className="mt-2 flex items-start gap-3">
                  <img
                    src={s.qrDataUrl}
                    alt="QQ 登录二维码"
                    className="h-[132px] w-[132px] rounded-md border border-border bg-white p-1"
                  />
                  <span className="text-[11px] leading-5 text-muted-foreground/80">
                    扫码后这里会自动变成「已登录」，
                    然后去 WebUI 的「网络配置」建 HTTP 3000 / WS 3001。
                  </span>
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => void window.nova.napcat.openWebui()}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-[11px] font-medium text-foreground"
            >
              <ExternalLink className="h-3 w-3" />
              {s?.loggedIn ? '打开 WebUI' : '在浏览器扫码'}
            </button>
          </div>
          {s?.webuiToken && (
            <div className="mt-2 flex items-center gap-2 text-[11px] leading-5 text-muted-foreground">
              <span>WebUI token</span>
              <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                {s.webuiToken}
              </code>
              <button
                type="button"
                onClick={() => void navigator.clipboard.writeText(s.webuiToken ?? '')}
                className="rounded border border-border px-1.5 py-0.5 text-[10px] hover:text-foreground"
              >
                复制
              </button>
              <span className="text-muted-foreground/70">（WebUI 登录页要填的就是它）</span>
            </div>
          )}
        </div>

        {/* 4. 收尾 */}
        <div className={stepCls(canFinish)}>
          <div className="font-medium text-foreground">4. 写入配置并启用</div>
          <p className="mt-1 text-[12px] leading-5 text-muted-foreground">
            把端口写进 qq-mcp 的配置并热重载。之后在聊天里说「查一下 QQ 的连接状态」即可自检。
          </p>

          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="mt-2 text-[11px] text-muted-foreground hover:text-foreground"
          >
            {showAdvanced ? '收起高级设置' : '高级设置（token / 端口）'}
          </button>
          {showAdvanced && (
            <div className="mt-2 grid grid-cols-2 gap-2">
              <label className="col-span-2 text-[11px] text-muted-foreground">
                OneBot token（WebUI 里设了才需要填）
                <input
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="留空表示无 token"
                  className="mt-1 h-8 w-full rounded-md border border-border bg-surface-sunken px-2 text-[12px] text-foreground outline-none focus:border-border-strong"
                />
              </label>
            </div>
          )}

          <div className="mt-3 flex items-center justify-between gap-3">
            {!s?.pluginInstalled && (
              <span className="text-[11px] text-muted-foreground">
                先在插件市场点「添加」，这里才能写配置。
              </span>
            )}
            <button
              type="button"
              disabled={!canFinish || busy === 'finish'}
              onClick={() =>
                void run('finish', () => window.nova.napcat.finish({ token }), '已接入，去聊天里试试')
              }
              className={cn(
                'ml-auto inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-3 text-[12px] font-medium',
                canFinish
                  ? 'bg-foreground text-background'
                  : 'cursor-not-allowed bg-muted text-muted-foreground'
              )}
            >
              {busy === 'finish' ? <Spinner size="sm" /> : <Check className="h-3.5 w-3.5" />}
              完成接入
            </button>
          </div>
        </div>

        <div className="flex items-start gap-2 rounded-lg bg-muted/50 p-3 text-[11px] leading-5 text-muted-foreground">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            NapCat 是非官方协议端，用个人号接入存在被风控/封禁的风险，建议使用小号。Nova 只与本机
            127.0.0.1 上的 NapCat 通信，不会把你的 QQ 凭据上送服务器。
          </span>
        </div>
      </div>
    </Modal>
  )
}
