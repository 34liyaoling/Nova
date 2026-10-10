import { useState, useCallback, type FormEvent } from 'react'
import { User, Lock, Eye, EyeOff, LogIn, ExternalLink } from 'lucide-react'
import { Button, Input } from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'

interface LoginFormProps {
  /** 打开官网注册页（系统浏览器） */
  onOpenRegister: () => void
  /** Switch to the forgot-password view */
  onSwitchToForgot?: () => void
}

/**
 * Login form — accepts a username / email / phone account plus a password.
 *
 * On submit the form validates locally, then delegates to
 * `useAuthStore.login`.  When login succeeds the store flips
 * `isAuthenticated` to `true`, which makes App.tsx swap the canvas back to
 * `<ChatView />` — no navigation is needed here.
 */
export function LoginForm({ onOpenRegister, onSwitchToForgot }: LoginFormProps) {
  const login = useAuthStore((s) => s.login)
  const isLoading = useAuthStore((s) => s.isLoading)
  const error = useAuthStore((s) => s.error)
  const clearError = useAuthStore((s) => s.clearError)

  const [account, setAccount] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [errors, setErrors] = useState<{ account?: string; password?: string }>({})

  const validate = useCallback((): boolean => {
    const next: { account?: string; password?: string } = {}
    if (!account.trim()) next.account = '请输入账号'
    if (!password) next.password = '请输入密码'
    setErrors(next)
    return Object.keys(next).length === 0
  }, [account, password])

  const handleSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      clearError()
      if (!validate()) return
      await login(account.trim(), password)
    },
    [account, password, login, clearError, validate]
  )

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <Input
        label="账号"
        placeholder="用户名 / 邮箱 / 手机号"
        value={account}
        onChange={(e) => {
          setAccount(e.target.value)
          if (errors.account) setErrors((prev) => ({ ...prev, account: undefined }))
          if (error) clearError()
        }}
        leftIcon={<User className="h-4 w-4" />}
        errorText={errors.account}
        autoComplete="username"
      />

      <Input
        label="密码"
        type={showPassword ? 'text' : 'password'}
        placeholder="请输入密码"
        value={password}
        onChange={(e) => {
          setPassword(e.target.value)
          if (errors.password) setErrors((prev) => ({ ...prev, password: undefined }))
          if (error) clearError()
        }}
        leftIcon={<Lock className="h-4 w-4" />}
        errorText={errors.password}
        rightAction={
          <button
            type="button"
            onClick={() => setShowPassword((prev) => !prev)}
            className="text-muted-foreground transition-colors hover:text-foreground"
            tabIndex={-1}
            aria-label={showPassword ? '隐藏密码' : '显示密码'}
          >
            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        }
        autoComplete="current-password"
      />

      {error && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* 「登录」与「注册账号」并列成两个显式按钮：未登录时中间画布就是登录页，
          新用户入口只有这里，做成文字链太容易看漏。 */}
      <div className="flex flex-col gap-2">
        {/* 主按钮改为纯黑：登录页是未登录时的第一屏，纯黑提交键与浅色画布对比最强。
            需显式压掉 primary 自带的 hover:opacity-90，否则悬停会整体变淡。 */}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          isLoading={isLoading}
          leftIcon={<LogIn className="h-4 w-4" />}
          className="w-full bg-black text-white hover:bg-neutral-800 hover:opacity-100"
        >
          登录
        </Button>

        {/* 注册仍走官网（桌面端不内建注册表单），用系统浏览器打开官网注册页。 */}
        <Button
          type="button"
          variant="outline"
          size="lg"
          leftIcon={<ExternalLink className="h-4 w-4" />}
          className="w-full"
          onClick={onOpenRegister}
        >
          注册账号
        </Button>
      </div>

      {onSwitchToForgot && (
        <p className="text-center text-sm text-muted-foreground">
          <button
            type="button"
            onClick={onSwitchToForgot}
            className="font-medium underline-offset-4 transition-colors hover:text-foreground hover:underline"
          >
            忘记密码？
          </button>
        </p>
      )}
    </form>
  )
}
