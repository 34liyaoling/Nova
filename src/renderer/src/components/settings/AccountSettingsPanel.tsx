import { useEffect, useState } from 'react'
import { LogOut } from 'lucide-react'
import { Button, showToast } from '@/components/ui'
import { getBalance } from '@/services/billing'
import { useAuthStore } from '@/stores/authStore'
import { SettingsCard, SettingsPage, SettingsRow } from './SettingsPrimitives'

/**
 * 设置 →「账号」。
 *
 * <h3>为什么单独一页</h3>
 * 账户信息原先只散在两处：侧栏底部的用户菜单（点一下弹 toast 告诉你账号和邮箱）、
 * 以及一个独立的钱包弹窗。用户想问「我这是哪个账号、还剩多少钱、怎么退出」时，
 * 得先知道去哪个入口找。这一页把三件事并到一处，顺序按「我是谁 → 我还有多少钱 →
 * 我要退出」排。
 *
 * <h3>为什么余额是只读的</h3>
 * 充值要选金额、拉收银台、等回调，是一段有状态流程，硬塞进设置页会把这一页变成
 * 半个收银台。这里只显示余额并给「去充值」直达钱包 —— 点开即把设置关掉，避免两层
 * 弹窗叠在一起。
 */

/** 金额字符串的展示：后端已保证是两位小数，这里只兜空值与异常载荷。 */
function fmtBalance(balance: unknown): string {
  if (typeof balance !== 'string' || balance.trim() === '') return '—'
  return `¥ ${balance}`
}

export interface AccountSettingsPanelProps {
  /** 打开钱包弹窗（由 SettingsDialog 透传，Sidebar 负责真正的开关）。 */
  onOpenWallet?: () => void
}

export function AccountSettingsPanel({ onOpenWallet }: AccountSettingsPanelProps): JSX.Element {
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)
  const [balance, setBalance] = useState<string | null>(null)

  useEffect(() => {
    if (!user) {
      setBalance(null)
      return
    }
    let alive = true
    void getBalance()
      .then((b) => {
        // 余额是字符串（后端避免浮点误差）；拿不到就按「未知」展示，不猜 0。
        if (alive) setBalance(typeof b?.balance === 'string' ? b.balance : null)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [user])

  const value = (text: string | null | undefined): JSX.Element => (
    <span className={text ? 'font-mono text-[12px] text-foreground/80' : 'text-[11.5px] text-muted-foreground/70'}>
      {!user ? '—' : text || '未绑定'}
    </span>
  )

  return (
    <SettingsPage
      eyebrow="账号"
      title="账户与余额"
      description="登录状态、账户信息与余额。"
    >
      <SettingsCard title="账户信息">
        {/* 头像只出现在左栏身份卡上：这页再放一枚，同一张脸会在同一屏里出现两次。 */}
        <SettingsRow label="用户名">{value(user?.username)}</SettingsRow>
        <SettingsRow label="登录账号">{value(user?.userAccount)}</SettingsRow>
        <SettingsRow label="邮箱">{value(user?.email)}</SettingsRow>
        <SettingsRow label="手机号">{value(user?.phone)}</SettingsRow>
      </SettingsCard>

      <SettingsCard title="余额" description="按实际用量扣费，充值后即时到账。">
        <SettingsRow label="账户余额">
          <span className="font-mono text-[15px] font-medium tabular-nums text-foreground">
            {fmtBalance(balance)}
          </span>
          <Button size="sm" variant="outline" onClick={onOpenWallet} disabled={!user || !onOpenWallet}>
            去充值
          </Button>
        </SettingsRow>
      </SettingsCard>

      {/* 退出登录不占卡片：它不是一个「设置项」，硬套行容器反而让这条最该显眼的动作
          沉进一堆灰字里。与参考产品一致，页尾右侧留一枚独立按钮即可。 */}
      <div className="flex justify-end">
        <Button
          size="sm"
          variant="ghost"
          disabled={!user}
          leftIcon={<LogOut className="h-3.5 w-3.5" />}
          onClick={() => {
            void logout()
            showToast('info', '已退出登录')
          }}
        >
          退出登录
        </Button>
      </div>
    </SettingsPage>
  )
}
