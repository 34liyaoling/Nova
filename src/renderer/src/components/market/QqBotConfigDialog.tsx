import { useCallback, useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { Badge, Button, Input, Modal, SectionLabel, Spinner, showToast } from '@/components/ui'
import type { QqBotConfigView } from '@shared/types'

/**
 * 插件市场 →「QQ 机器人」卡片的凭据配置弹层。
 *
 * <h3>为什么入口在市场而不是设置页</h3>
 * 它是插件的能力配置，不属于全局偏好。把入口放在市场卡片上，
 * 用户点「添加」之后紧接着就能配置，路径最短；设置页不该为单个插件开分区。
 *
 * <h3>密钥处理</h3>
 * 只写不读：输入框留空表示「沿用已保存的密钥」，主进程只回尾 4 位用于核对。
 * 保存后主进程会重启 qqbot 这个 MCP server，让新 env 生效。
 */
export interface QqBotConfigDialogProps {
  isOpen: boolean
  onClose: () => void
  /** 保存成功后回调，用于让市场卡片刷新「已配置」标记。 */
  onSaved?: (view: QqBotConfigView) => void
}

export function QqBotConfigDialog({ isOpen, onClose, onSaved }: QqBotConfigDialogProps): JSX.Element {
  const [config, setConfig] = useState<QqBotConfigView | null>(null)
  const [appId, setAppId] = useState('')
  const [secret, setSecret] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const view = await window.nova.getQqBotConfig()
    setConfig(view)
    setAppId(view.appId)
  }, [])

  // 每次打开都重新读：用户可能刚在别处装/卸过插件。
  useEffect(() => {
    if (isOpen) void load()
  }, [isOpen, load])

  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    try {
      const res = await window.nova.saveQqBotConfig({ appId, secret })
      setConfig(res)
      setSecret('')
      if (res.ok && !res.error) {
        showToast('success', '凭据已保存，机器人服务已重启')
        onSaved?.(res)
      } else if (res.ok) {
        // 凭据写盘成功但服务没起来：把原因原样给用户，不要只说"失败"
        showToast('info', res.error ?? '已保存，但服务未能启动')
        onSaved?.(res)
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
    <Modal isOpen={isOpen} onClose={onClose} size="lg" title="QQ 机器人凭据">
      <div className="flex flex-col gap-5">
        <div>
          <SectionLabel>接入信息</SectionLabel>
          <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
            走 QQ 开放平台官方通道（WebSocket + 官方 API）。在开放平台 → 你的机器人 → 开发设置 →
            AppID 接入凭证 里拿这两个值。
          </p>
        </div>

        {config && !config.installed && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-[12px] leading-relaxed text-amber-700 dark:text-amber-400">
            还没添加 QQ 机器人插件。请先在市场卡片上点「添加」，再回来填凭据。
          </div>
        )}

        {config && config.installed && (
          <div className="flex items-center gap-2">
            <Badge variant={config.secretSet ? 'success' : 'secondary'}>
              {config.secretSet ? `已配置（密钥尾号 ${config.secretTail}）` : '未配置凭据'}
            </Badge>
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
              平台不明文存储密钥，后台的「查看」实际是重置（旧密钥立即作废）。密钥只保存在本机
              mcp.json，不上传。
            </p>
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
            <li>· 拿不到好友列表与 QQ 号（只有 openid 与昵称）</li>
            <li>· 主动消息额度：单聊每人每月 4 条；群侧 20 qpm、1000 条/群/天</li>
            <li>· 撤回仅限自己发出的、2 分钟内的消息</li>
          </ul>
        </div>

        <div className="flex items-center justify-end gap-3">
          <Button variant="ghost" onClick={() => void load()} disabled={saving}>
            重新读取
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={saving || !config?.installed}>
            {saving ? <Spinner className="mr-2 h-3.5 w-3.5" /> : null}
            保存并重启服务
          </Button>
        </div>
      </div>
    </Modal>
  )
}
