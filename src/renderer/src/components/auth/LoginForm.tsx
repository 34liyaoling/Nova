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
 * `isAuthenticated` to `true`, which causes `AuthGate` to render the
 * main application automatically — no navigation is needed here.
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

      <Button
        type="submit"
        variant="primary"
        size="lg"
        isLoading={isLoading}
        leftIcon={<LogIn className="h-4 w-4" />}
        className="w-full"
      >
        登录
      </Button>

      <p className="text-center text-sm text-muted-foreground">
        还没有账号？{' '}
        <button
          type="button"
          onClick={onOpenRegister}
          className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 transition-colors hover:underline"
        >
          去官网注册
          <ExternalLink className="h-3.5 w-3.5" />
        </button>
      </p>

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
