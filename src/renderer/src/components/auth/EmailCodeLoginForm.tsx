import { useState, useCallback, useEffect, useRef, type FormEvent } from 'react'
import { Mail, ShieldCheck, LogIn, ExternalLink } from 'lucide-react'
import { Button, Input } from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'
import { sendLoginCode } from '@/services/auth'

interface EmailCodeLoginFormProps {
  /** 打开官网注册页（系统浏览器）——未注册邮箱被后端拒绝时给用户一条出路 */
  onOpenRegister: () => void
}

/**
 * 邮箱验证码登录表单 —— 与账号密码登录并列的登录方式。
 *
 * 发码复用 /api/auth/send-code（purpose=login，60s 冷却由后端兜底 + 前端倒计时展示）；
 * 提交走 useAuthStore.loginByEmailCode，成功后 isAuthenticated 翻转，
 * App.tsx 把画布切回 ChatView —— 与密码登录同一套流转，无需额外导航。
 */
export function EmailCodeLoginForm({ onOpenRegister }: EmailCodeLoginFormProps) {
  const loginByEmailCode = useAuthStore((s) => s.loginByEmailCode)
  const isLoading = useAuthStore((s) => s.isLoading)
  const error = useAuthStore((s) => s.error)
  const clearError = useAuthStore((s) => s.clearError)

  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [sending, setSending] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  const [sendNotice, setSendNotice] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // 卸载（登录成功切走 / 切换登录方式）时必须停表：否则 interval 继续
  // 对已卸载组件 setState，并泄漏到下次挂载的冷却判断。
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
    }
  }, [])

  const handleSendCode = useCallback(async () => {
    setSendNotice(null)
    if (!email.trim()) {
      setSendNotice('请输入邮箱')
      return
    }
    setSending(true)
    try {
      await sendLoginCode(email.trim())
      setSendNotice('验证码已发送，请查收邮箱')
      // 60s 倒计时与后端 send interval 对齐（ForgotPasswordForm 同款写法）
      if (timerRef.current) clearInterval(timerRef.current)
      setCooldown(60)
      timerRef.current = setInterval(() => {
        setCooldown((c) => {
          if (c <= 1) {
            if (timerRef.current) clearInterval(timerRef.current)
            timerRef.current = null
            return 0
          }
          return c - 1
        })
      }, 1000)
    } catch (err) {
      setSendNotice(err instanceof Error ? err.message : '验证码发送失败')
    } finally {
      setSending(false)
    }
  }, [email])

  const handleSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      clearError()
      if (!email.trim()) {
        setSendNotice('请输入邮箱')
        return
      }
      if (!code.trim()) {
        setSendNotice('请输入验证码')
        return
      }
      setSendNotice(null)
      await loginByEmailCode(email.trim(), code.trim())
    },
    [email, code, loginByEmailCode, clearError]
  )

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Input
            label="邮箱"
            type="email"
            placeholder="请输入注册邮箱"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value)
              if (sendNotice) setSendNotice(null)
              if (error) clearError()
            }}
            leftIcon={<Mail className="h-4 w-4" />}
            autoComplete="email"
          />
        </div>
        <Button
          type="button"
          variant="secondary"
          size="md"
          isLoading={sending}
          disabled={cooldown > 0}
          onClick={() => void handleSendCode()}
          className="whitespace-nowrap"
        >
          {cooldown > 0 ? `${cooldown}s 后重发` : '发送验证码'}
        </Button>
      </div>

      <Input
        label="验证码"
        placeholder="6 位数字验证码"
        value={code}
        onChange={(e) => {
          setCode(e.target.value)
          if (error) clearError()
        }}
        leftIcon={<ShieldCheck className="h-4 w-4" />}
        autoComplete="one-time-code"
        inputMode="numeric"
        maxLength={6}
      />

      {sendNotice && (
        <div className="rounded-lg border border-border bg-surface-sunken px-3 py-2 text-sm text-muted-foreground">
          {sendNotice}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* 与密码登录一致的纯黑主按钮，视觉上两种登录方式完全对等 */}
      <div className="flex flex-col gap-2">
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
    </form>
  )
}
