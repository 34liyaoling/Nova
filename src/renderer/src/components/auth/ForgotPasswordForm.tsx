import { useState, useCallback, useEffect, useRef, type FormEvent } from 'react'
import { Mail, KeyRound, ShieldCheck, ArrowLeft } from 'lucide-react'
import { Button, Input } from '@/components/ui'
import { forgotPassword, resetPassword } from '@/services/auth'

interface ForgotPasswordFormProps {
  /** Back to the login view */
  onBackToLogin: () => void
}

type Notice = { type: 'ok' | 'err'; text: string } | null

/**
 * Forgot-password / email reset view.
 *
 * Step 1: enter the bound email and request a 6-digit verification code
 * (sent via SMTP).  Step 2: enter the code and a new password, then submit
 * to reset.  On success prompts the user to go back and log in.
 */
export function ForgotPasswordForm({ onBackToLogin }: ForgotPasswordFormProps) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [sending, setSending] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  const [notice, setNotice] = useState<Notice>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // 卸载（返回登录 / 登录成功）时停表，避免对已卸载组件 setState 与 interval 泄漏。
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
    }
  }, [])

  const handleSendCode = useCallback(async () => {
    setNotice(null)
    if (!email.trim()) {
      setNotice({ type: 'err', text: '请输入邮箱' })
      return
    }
    setSending(true)
    try {
      await forgotPassword(email.trim())
      setNotice({ type: 'ok', text: '验证码已发送，请查收邮箱' })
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
      setNotice({
        type: 'err',
        text: err instanceof Error ? err.message : '验证码发送失败'
      })
    } finally {
      setSending(false)
    }
  }, [email])

  const handleSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      setNotice(null)
      if (!email.trim() || !code.trim() || !password) {
        setNotice({ type: 'err', text: '请填写邮箱、验证码和新密码' })
        return
      }
      setSubmitting(true)
      try {
        await resetPassword({
          target: email.trim(),
          verifyCode: code.trim(),
          newPassword: password
        })
        setNotice({ type: 'ok', text: '密码重置成功，请用新密码登录' })
        setPassword('')
        setCode('')
      } catch (err) {
        setNotice({
          type: 'err',
          text: err instanceof Error ? err.message : '密码重置失败'
        })
      } finally {
        setSubmitting(false)
      }
    },
    [email, code, password]
  )

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <div className="mb-1 text-center">
        <p className="text-sm font-medium text-foreground">忘记密码</p>
        <p className="mt-1 text-xs text-muted-foreground">
          通过绑定邮箱重置密码
        </p>
      </div>

      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Input
            label="邮箱"
            type="email"
            placeholder="请输入注册邮箱"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            leftIcon={<Mail className="h-4 w-4" />}
          />
        </div>
        <Button
          type="button"
          variant="secondary"
          size="md"
          isLoading={sending}
          disabled={cooldown > 0}
          onClick={handleSendCode}
          className="whitespace-nowrap"
        >
          {cooldown > 0 ? `${cooldown}s 后重发` : '发送验证码'}
        </Button>
      </div>

      <Input
        label="验证码"
        placeholder="6 位数字验证码"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        leftIcon={<ShieldCheck className="h-4 w-4" />}
      />

      <Input
        label="新密码"
        type="password"
        placeholder="至少8位，含大小写、数字和特殊字符"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        leftIcon={<KeyRound className="h-4 w-4" />}
      />

      {notice && (
        <div
          className={`rounded-lg border px-3 py-2 text-sm ${
            notice.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600'
              : 'border-destructive/30 bg-destructive/10 text-destructive'
          }`}
        >
          {notice.text}
        </div>
      )}

      <Button
        type="submit"
        variant="primary"
        size="lg"
        isLoading={submitting}
        className="w-full"
      >
        重置密码
      </Button>

      <p className="text-center text-sm text-muted-foreground">
        <button
          type="button"
          onClick={onBackToLogin}
          className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 transition-colors hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          返回登录
        </button>
      </p>
    </form>
  )
}

export default ForgotPasswordForm