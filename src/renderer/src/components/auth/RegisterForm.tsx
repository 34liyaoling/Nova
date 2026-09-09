import {
  useState,
  useCallback,
  useEffect,
  useRef,
  type FormEvent
} from 'react'
import { UserPlus, Lock, Eye, EyeOff, Mail, Phone, Send } from 'lucide-react'
import { Button, Input, showToast } from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'
import { sendCode } from '@/services/auth'
import { PASSWORD_RULES } from '@/utils/constants'
import { cn } from '@/utils/cn'
import type { RegisterRequest } from '@shared/types'

type VerifyType = 'email' | 'phone'
type GenderOption = '' | 'male' | 'female' | 'other'

interface RegisterFormProps {
  /** Switch to the login tab */
  onSwitchToLogin: () => void
}

interface FieldErrors {
  username?: string
  password?: string
  target?: string
  verifyCode?: string
  age?: string
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_PATTERN = /^\d{6,15}$/

/** Seconds the "send code" button stays disabled after a successful send. */
const COUNTDOWN_SECONDS = 60

export function RegisterForm({ onSwitchToLogin }: RegisterFormProps) {
  const register = useAuthStore((s) => s.register)
  const isLoading = useAuthStore((s) => s.isLoading)
  const error = useAuthStore((s) => s.error)
  const clearError = useAuthStore((s) => s.clearError)

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [verifyType, setVerifyType] = useState<VerifyType>('email')
  const [target, setTarget] = useState('')
  const [verifyCode, setVerifyCode] = useState('')
  const [gender, setGender] = useState<GenderOption>('')
  const [age, setAge] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [errors, setErrors] = useState<FieldErrors>({})

  // ── Verify-code countdown ──────────────────────────────────────────
  const [countdown, setCountdown] = useState(0)
  const [isSendingCode, setIsSendingCode] = useState(false)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Clean up the interval if the component unmounts mid-countdown.
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
    }
  }, [])

  const startCountdown = useCallback(() => {
    setCountdown(COUNTDOWN_SECONDS)
    timerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          if (timerRef.current) {
            clearInterval(timerRef.current)
            timerRef.current = null
          }
          return 0
        }
        return prev - 1
      })
    }, 1000)
  }, [])

  // ── Validation helpers ─────────────────────────────────────────────

  const validateTarget = useCallback((): string | undefined => {
    const trimmed = target.trim()
    if (!trimmed) {
      return verifyType === 'email' ? '请输入邮箱' : '请输入手机号'
    }
    if (verifyType === 'email' && !EMAIL_PATTERN.test(trimmed)) {
      return '请输入有效的邮箱地址'
    }
    if (verifyType === 'phone' && !PHONE_PATTERN.test(trimmed)) {
      return '请输入有效的手机号'
    }
    return undefined
  }, [target, verifyType])

  const validate = useCallback((): boolean => {
    const next: FieldErrors = {}

    // Username: 3–50 characters
    const usernameTrimmed = username.trim()
    if (!usernameTrimmed) {
      next.username = '请输入用户名'
    } else if (usernameTrimmed.length < 3 || usernameTrimmed.length > 50) {
      next.username = '用户名长度需为 3-50 位'
    }

    // Password: length + complexity
    if (!password) {
      next.password = '请输入密码'
    } else if (
      password.length < PASSWORD_RULES.minLength ||
      password.length > PASSWORD_RULES.maxLength
    ) {
      next.password = `密码长度需为 ${PASSWORD_RULES.minLength}-${PASSWORD_RULES.maxLength} 位`
    } else if (!PASSWORD_RULES.pattern.test(password)) {
      next.password = '密码需包含大小写字母、数字和特殊字符'
    }

    // Email / phone target
    const targetError = validateTarget()
    if (targetError) next.target = targetError

    // Verify code
    if (!verifyCode.trim()) next.verifyCode = '请输入验证码'

    setErrors(next)
    return Object.keys(next).length === 0
  }, [username, password, verifyCode, validateTarget])

  // ── Actions ────────────────────────────────────────────────────────

  const handleSendCode = useCallback(async () => {
    const targetError = validateTarget()
    if (targetError) {
      setErrors((prev) => ({ ...prev, target: targetError }))
      return
    }

    setIsSendingCode(true)
    try {
      await sendCode({ target: target.trim(), type: verifyType })
      showToast('success', '验证码已发送')
      startCountdown()
    } catch {
      showToast('error', '验证码发送失败，请稍后重试')
    } finally {
      setIsSendingCode(false)
    }
  }, [target, verifyType, validateTarget, startCountdown])

  const handleSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault()
      clearError()
      if (!validate()) return

      // Parse optional age
      let ageValue: number | undefined
      if (age.trim()) {
        ageValue = parseInt(age, 10)
        if (Number.isNaN(ageValue) || ageValue < 1 || ageValue > 150) {
          setErrors((prev) => ({ ...prev, age: '请输入有效的年龄' }))
          return
        }
      }

      const req: RegisterRequest = {
        username: username.trim(),
        password,
        verifyCode: verifyCode.trim(),
        verifyType,
        ...(verifyType === 'email'
          ? { email: target.trim() }
          : { phone: target.trim() }),
        ...(gender ? { gender: gender as 'male' | 'female' | 'other' } : {}),
        ...(ageValue !== undefined ? { age: ageValue } : {})
      }

      const success = await register(req)
      if (success) {
        showToast('success', '注册成功')
        onSwitchToLogin()
      }
    },
    [
      username,
      password,
      target,
      verifyType,
      verifyCode,
      gender,
      age,
      register,
      clearError,
      validate,
      onSwitchToLogin
    ]
  )

  /** Clear a single field error (used in onChange handlers). */
  const clearFieldError = (field: keyof FieldErrors) => {
    setErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev))
  }

  // ── Render ─────────────────────────────────────────────────────────

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <Input
        label="用户名"
        placeholder="3-50 位字符"
        value={username}
        onChange={(e) => {
          setUsername(e.target.value)
          clearFieldError('username')
          if (error) clearError()
        }}
        leftIcon={<UserPlus className="h-4 w-4" />}
        errorText={errors.username}
        autoComplete="username"
        maxLength={50}
      />

      <Input
        label="密码"
        type={showPassword ? 'text' : 'password'}
        placeholder={`${PASSWORD_RULES.minLength}-${PASSWORD_RULES.maxLength} 位，含大小写字母、数字、特殊字符`}
        value={password}
        onChange={(e) => {
          setPassword(e.target.value)
          clearFieldError('password')
          if (error) clearError()
        }}
        leftIcon={<Lock className="h-4 w-4" />}
        helperText={`密码需 ${PASSWORD_RULES.minLength}-${PASSWORD_RULES.maxLength} 位，包含大小写字母、数字和特殊字符`}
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
        autoComplete="new-password"
        maxLength={PASSWORD_RULES.maxLength}
      />

      {/* Verify-type toggle */}
      <div className="flex gap-1 rounded-lg bg-muted/50 p-1">
        {(['email', 'phone'] as const).map((type) => (
          <button
            key={type}
            type="button"
            onClick={() => {
              setVerifyType(type)
              setTarget('')
              clearFieldError('target')
            }}
            className={cn(
              'flex-1 rounded-md py-1.5 text-sm font-medium transition-colors',
              verifyType === type
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {type === 'email' ? '邮箱' : '手机'}
          </button>
        ))}
      </div>

      <Input
        label={verifyType === 'email' ? '邮箱' : '手机号'}
        type={verifyType === 'email' ? 'email' : 'tel'}
        placeholder={verifyType === 'email' ? '请输入邮箱' : '请输入手机号'}
        value={target}
        onChange={(e) => {
          setTarget(e.target.value)
          clearFieldError('target')
          if (error) clearError()
        }}
        leftIcon={
          verifyType === 'email' ? (
            <Mail className="h-4 w-4" />
          ) : (
            <Phone className="h-4 w-4" />
          )
        }
        errorText={errors.target}
      />

      {/* Verify code + send button */}
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Input
            label="验证码"
            placeholder="请输入验证码"
            value={verifyCode}
            onChange={(e) => {
              setVerifyCode(e.target.value)
              clearFieldError('verifyCode')
              if (error) clearError()
            }}
            errorText={errors.verifyCode}
            autoComplete="one-time-code"
          />
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={handleSendCode}
          disabled={countdown > 0 || isSendingCode}
          isLoading={isSendingCode}
          className="shrink-0"
          leftIcon={
            !isSendingCode && !countdown ? <Send className="h-4 w-4" /> : undefined
          }
        >
          {countdown > 0 ? `${countdown}s后重发` : '发送验证码'}
        </Button>
      </div>

      {/* Gender + Age */}
      <div className="flex gap-3">
        <div className="flex flex-1 flex-col gap-1.5">
          <label className="text-sm font-medium text-foreground">性别（选填）</label>
          <select
            value={gender}
            onChange={(e) => setGender(e.target.value as GenderOption)}
            className="h-10 w-full rounded-lg border border-border bg-input px-3 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">不指定</option>
            <option value="male">男</option>
            <option value="female">女</option>
            <option value="other">其他</option>
          </select>
        </div>
        <div className="w-28">
          <Input
            label="年龄（选填）"
            type="number"
            placeholder="年龄"
            value={age}
            onChange={(e) => {
              setAge(e.target.value)
              clearFieldError('age')
              if (error) clearError()
            }}
            errorText={errors.age}
            min={1}
            max={150}
          />
        </div>
      </div>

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
        leftIcon={<UserPlus className="h-4 w-4" />}
        className="w-full"
      >
        注册
      </Button>

      <p className="text-center text-sm text-muted-foreground">
        已有账号？{' '}
        <button
          type="button"
          onClick={onSwitchToLogin}
          className="font-medium text-foreground underline-offset-4 transition-colors hover:underline"
        >
          登录
        </button>
      </p>
    </form>
  )
}
