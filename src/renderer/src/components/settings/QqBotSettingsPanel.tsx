import { useCallback, useEffect, useState } from 'react'
import { MessageSquare, ShieldCheck } from 'lucide-react'
import { Badge, Button, Input, SectionLabel, Spinner, showToast } from '@/components/ui'
import type { QqBotConfigView } from '@shared/types'

/**
 * 设置 →「QQ 机器人」。
 *
 * <h3>为什么是 BYO（自带凭据）</h3>
 * QQ 官方 Bot 走开放平台，每个开发者有自己的 AppID / AppSecret。之前没有这一页，
 * 用户只能手改 `mcp.json` —— 那是开发者行为，不是产品体验。
 *
 * <h3>密钥处理</h3>
 * 只写不读：输入框留空表示「沿用已保存的密钥」，主进程只回尾 4 位用于核对。
 * 保存后主进程会重启 qqbot 这个 MCP server，让新 env 生效。
 *
 * <h3>能力边界（写在界面上，避免用户误解）</h3>
 * 官方通道没有历史消息接口，只能看「进程在线期间」收到的事件；群消息默认只收 @
 * 机器人的那些。这些限制不是配置项，改不了，所以直接说明。
 */
export function QqBotSettingsPanel(): JSX.Element {
  const [config, setConfig] = useState<QqBotConfigView | null>(null)
  const [appId, setAppId] = useState('')
  const [secret, setSecret] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const view = await window.nova.getQqBotConfig()
    setConfig(view)
    setAppId(view.appId)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    try {
      const res = await window.nova.saveQqBotConfig({ appId, secret })
      setConfig(res)
      setSecret('')
      if (res.ok && !res.error) {
        showToast('success', '凭据已保存，机器人服务已重启')
      } else if (res.ok) {
        // 凭据写盘成功但服务没起来：把原因原样给用户，不要只说"失败"
        showToast('info', res.error ?? '已保存，但服务未能启动')
      } else {
        showToast('error', res.error ?? '保存失败')
      }
    } catch {
      showToast('error', '保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <SectionLabel>QQ 机器人</SectionLabel>
        <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
          走 QQ 开放平台官方通道（WebSocket + 官方 API），合规可商用。需要你自己的机器人凭据：
          开放平台 → 你的机器人 → 开发设置 → AppID 接入凭证。
        </p>
      </div>

      {config && !config.installed && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-[12px] leading-relaxed text-amber-700 dark:text-amber-400">
          还没安装 QQ 机器人插件。请先到「插件市场」安装，再回来填凭据。
        </div>
      )}

      {config && config.installed && (
        <div className="flex items-center gap-2">
          <Badge variant={config.secretSet ? 'success' : 'secondary'}>
            {config.secretSet ? `已配置（密钥尾号 ${config.secretTail}）` : '未配置凭据'}
          </Badge>
          {config.error && <span className="text-[12px] text-amber-600">{config.error}</span>}
        </div>
      )}

      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <label className="text-[12px] font-medium text-foreground">AppID</label>
          <Input
            value={appId}
            onChange={(e) => setAppId(e.target.value)}
            placeholder="纯数字，例如 1906119814"
            disabled={!config?.installed}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-[12px] font-medium text-foreground">AppSecret</label>
          <Input
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={config?.secretSet ? '留空则沿用已保存的密钥' : '开放平台「重置 AppSecret」后得到的新密钥'}
            disabled={!config?.installed}
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            平台不明文存储密钥：后台的「查看」实际是重置（旧密钥立即作废）。密钥只保存在本机
            `mcp.json`，不会上传。
          </p>
        </div>

        <div className="flex items-center gap-3 pt-1">
          <Button
            variant="primary"
            onClick={() => void save()}
            disabled={saving || !config?.installed}
          >
            {saving ? <Spinner className="mr-2 h-3.5 w-3.5" /> : null}
            保存并重启服务
          </Button>
          <Button variant="ghost" onClick={() => void load()} disabled={saving}>
            重新读取
          </Button>
        </div>
      </div>

      <div className="rounded-lg border border-border/60 bg-muted/30 px-4 py-3">
        <div className="flex items-center gap-2 text-[12px] font-medium text-foreground">
          <ShieldCheck className="h-3.5 w-3.5" />
          官方通道的能力边界
        </div>
        <ul className="mt-2 space-y-1 text-[11px] leading-relaxed text-muted-foreground">
          <li>· 没有历史消息接口：只能看到机器人进程在线期间收到的事件（滚动保留 24 小时）</li>
          <li>· 群消息默认只收 @ 机器人的；要收全量需在开放平台开启「接收所有消息」</li>
          <li>· 机器人不能被主动加好友；好友列表、QQ 号都拿不到（只有 openid 与昵称）</li>
          <li>· 主动消息额度：单聊每人每月 4 条；群侧 20 qpm、1000 条/群/天</li>
          <li>· 撤回仅限自己发出的、2 分钟内的消息</li>
        </ul>
      </div>
    </div>
  )
}
