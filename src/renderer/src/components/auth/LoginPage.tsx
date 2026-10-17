import { useEffect, useState } from 'react'
import { Globe, Info, WifiOff } from 'lucide-react'
import { Button, showToast } from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'
import { WEB_LOGIN_ENABLED } from '@/utils/constants'
import { LoginForm } from './LoginForm'
import { EmailCodeLoginForm } from './EmailCodeLoginForm'
import { ForgotPasswordForm } from './ForgotPasswordForm'

type AuthView = 'login' | 'forgot'
/** 登录方式：账号密码 / 邮箱验证码 */
type LoginMode = 'password' | 'email-code'

/**
 * 登录页 —— 未登录时占据正文画布（中间容器）。
 *
 * 取代原先「左下角用户菜单 → 上拉弹窗」的登录方式：未登录时不再放行到主界面，
 * 而是把中间那张画布整块让给登录页 —— 账号密码表单 + 明确的「登录 / 注册账号」
 * 按钮 + 一行指导信息（首次使用先去官网注册）。未登录期间 App 会把两侧栏/右栏
 * 设为不可点击（pointer-events-none），只有本页可交互。
 *
 * 视图切换用 `key` 触发重挂载，从而重放 fade-in 动画（与旧登录弹窗一致）。
 *
 * 网页登录入口由 `WEB_LOGIN_ENABLED` 控制：链路已就绪但官网登录页尚未上线，
 * 故默认关闭；打开时表单上方多一个「使用网页登录」按钮，密码表单保留作兜底。
 */
export function LoginPage() {
  const checkSession = useAuthStore((s) => s.checkSession)
  const clearError = useAuthStore((s) => s.clearError)
  const logoutWarning = useAuthStore((s) => s.logoutWarning)
  const dismissLogoutWarning = useAuthStore((s) => s.dismissLogoutWarning)
  // 冷启动时服务不可达（断网 / 超时）：明确提示网络问题，区别于「未登录」。
  const sessionCheckError = useAuthStore((s) => s.sessionCheckError)
  const isCheckingSession = useAuthStore((s) => s.isLoading)
  const [view, setView] = useState<AuthView>('login')
  const [loginMode, setLoginMode] = useState<LoginMode>('password')
  const [webLoginPending, setWebLoginPending] = useState(false)

  // 挂载时清掉上一次残留的错误提示（登出 / 会话过期后回到本页时）。
  useEffect(() => {
    clearError()
  }, [clearError])

  // 网页登录结果：成功 → 用 checkSession 刷出用户（isAuthenticated 变化后 App 会
  // 把画布切回 ChatView）；失败/超时 → 提示并复位按钮。
  useEffect(() => {
    if (!WEB_LOGIN_ENABLED) return
    const off = window.nova?.onWebLoginResult?.((result) => {
      setWebLoginPending(false)
      if (result.ok) {
        void checkSession()
      } else {
        showToast('error', result.error ?? '网页登录失败')
      }
    })
    return () => {
      off?.()
    }
  }, [checkSession])

  const handleWebLogin = async (): Promise<void> => {
    if (!window.nova?.startWebLogin) return
    setWebLoginPending(true)
    const result = await window.nova.startWebLogin()
    if (!result.ok) {
      setWebLoginPending(false)
      showToast('error', result.error ?? '无法发起网页登录')
    }
  }

  // 注册走官网：用系统浏览器打开官网注册页，注册完成后用户回到 Nova 登录。
  const handleOpenRegister = async (): Promise<void> => {
    if (!window.nova?.openWebRegister) {
      showToast('error', '当前环境不支持打开官网注册页')
      return
    }
    const result = await window.nova.openWebRegister()
    if (!result.ok) showToast('error', result.error ?? '无法打开官网注册页')
  }

  return (
    <div className="pointer-events-auto relative flex flex-1 flex-col items-center justify-center overflow-y-auto bg-card px-6 py-10">
      {/* 背景：极淡的主色光晕，让这张「画布」在未登录时有个视觉重心（不抢内容）。 */}
      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute left-1/2 top-[12%] h-64 w-64 -translate-x-1/2 rounded-full bg-primary/10 blur-3xl" />
      </div>

      <div className="motion-hero-in relative z-10 w-full max-w-[380px]">
        {logoutWarning && (
          <div role="alert" className="mb-5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-foreground">
            <p>{logoutWarning}</p>
            <button type="button" className="mt-2 underline" onClick={dismissLogoutWarning}>知道了</button>
          </div>
        )}
        {/* ── 品牌头 ─────────────────────────────────────────────────── */}
        <div className="mb-6 flex flex-col items-center text-center">
          <h1 className="font-serif text-2xl font-semibold text-foreground">登录 Nova</h1>
          <p className="mt-2 max-w-[300px] text-sm leading-relaxed text-muted-foreground">
            登录后即可创建任务，与 AI 协作编写代码、调试 Bug，交付生产级代码产物。
          </p>
        </div>

        {/* ── 认证卡 ─────────────────────────────────────────────────── */}
        <div
          key={view}
          className="fade-in rounded-2xl border border-border bg-card p-5 shadow-elevation-2"
        >
          {sessionCheckError && (
            <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-sunken px-3 py-2.5">
              <div className="flex items-start gap-2">
                <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {sessionCheckError}
                </p>
              </div>
              <button
                type="button"
                disabled={isCheckingSession}
                onClick={() => void checkSession()}
                className="shrink-0 rounded-md border border-border bg-card px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent/60 disabled:opacity-50"
              >
                重试
              </button>
            </div>
          )}

          {WEB_LOGIN_ENABLED && view === 'login' && (
            <div className="mb-5">
              <Button
                type="button"
                variant="primary"
                size="lg"
                className="w-full"
                isLoading={webLoginPending}
                leftIcon={<Globe className="h-4 w-4" />}
                onClick={() => void handleWebLogin()}
              >
                {webLoginPending ? '已在浏览器打开，请完成登录…' : '使用网页登录'}
              </Button>
              <div className="my-4 flex items-center gap-3">
                <span className="h-px flex-1 bg-border" />
                <span className="text-xs text-muted-foreground">或使用账号密码</span>
                <span className="h-px flex-1 bg-border" />
              </div>
            </div>
          )}

          {view === 'forgot' ? (
            <ForgotPasswordForm onBackToLogin={() => setView('login')} />
          ) : (
            <>
              {/* 登录方式切换：分段控件，与 weblogin 分隔线的「或使用账号密码」互不冲突 */}
              <div className="mb-5 grid grid-cols-2 gap-1 rounded-lg bg-surface-sunken p-1">
                <button
                  type="button"
                  onClick={() => setLoginMode('password')}
                  className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                    loginMode === 'password'
                      ? 'bg-card text-foreground shadow-elevation-1'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  账号密码
                </button>
                <button
                  type="button"
                  onClick={() => setLoginMode('email-code')}
                  className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                    loginMode === 'email-code'
                      ? 'bg-card text-foreground shadow-elevation-1'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  邮箱验证码
                </button>
              </div>
              {loginMode === 'email-code' ? (
                <EmailCodeLoginForm onOpenRegister={() => void handleOpenRegister()} />
              ) : (
                <LoginForm
                  onOpenRegister={() => void handleOpenRegister()}
                  onSwitchToForgot={() => setView('forgot')}
                />
              )}
            </>
          )}
        </div>

        {/* ── 指导信息 ───────────────────────────────────────────────── */}
        <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-border bg-surface-sunken px-3.5 py-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <p className="text-xs leading-relaxed text-muted-foreground">
            首次使用 Nova？请先点击「注册账号」前往官网完成注册，再回到此处登录（支持账号密码或邮箱验证码）；
            忘记密码可通过绑定邮箱重置。
          </p>
        </div>
      </div>
    </div>
  )
}

export default LoginPage
