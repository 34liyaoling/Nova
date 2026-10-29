import { app, ipcMain } from 'electron'
import { readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import { mcpManager, type McpServerConfig } from '../mcp/McpManager'
import type { QqBotConfigView } from '../../shared/types'

/**
 * 设置 →「QQ 机器人」的配置读写。
 *
 * <h3>为什么需要这一页</h3>
 * QQ 官方 Bot 是 BYO 模式：每个用户用自己的 AppID / AppSecret。没有这一页，
 * 用户只能手动去编辑 `mcp.json` —— 那是开发者的操作，不是产品该有的体验。
 *
 * <h3>密钥怎么处理</h3>
 * - 只写不读：`get-config` 不回传明文，只回「是否已设置 + 尾 4 位」用于核对；
 * - 写入 `mcp.json` 的 `servers.qqbot.env` 后立刻 detach + attach，
 *   让新环境变量对子进程生效（spawn 只在启动时读 env）。
 */

const SERVER_NAME = 'qqbot'
const APP_ID_RE = /^\d{5,20}$/

function configPath(): string {
  return join(app.getPath('userData'), 'mcp.json')
}

async function readMcpConfig(): Promise<{ servers: Record<string, McpServerConfig> }> {
  try {
    const parsed = JSON.parse(await readFile(configPath(), 'utf-8'))
    if (parsed?.servers && typeof parsed.servers === 'object') return parsed
  } catch {
    /* 文件不存在或损坏：按空配置处理 */
  }
  return { servers: {} }
}

export function registerQqBotHandlers(): void {
  ipcMain.handle('qqbot:get-config', async (): Promise<QqBotConfigView> => {
    const config = await readMcpConfig()
    const entry = config.servers[SERVER_NAME]
    if (!entry) {
      return { installed: false, appId: '', secretSet: false, secretTail: '' }
    }
    const env = entry.env ?? {}
    const secret = env.QQ_BOT_APP_SECRET ?? ''
    return {
      installed: true,
      appId: env.QQ_BOT_APP_ID ?? '',
      secretSet: secret.length > 0,
      secretTail: secret.length >= 4 ? secret.slice(-4) : ''
    }
  })

  ipcMain.handle(
    'qqbot:save-config',
    async (_e, input: { appId?: unknown; secret?: unknown }): Promise<QqBotConfigView & { ok: boolean }> => {
      const appId = typeof input?.appId === 'string' ? input.appId.trim() : ''
      const secret = typeof input?.secret === 'string' ? input.secret.trim() : ''

      if (!APP_ID_RE.test(appId)) {
        return {
          ok: false,
          installed: true,
          appId,
          secretSet: false,
          secretTail: '',
          error: 'AppID 应为纯数字（开放平台 → 开发设置 → AppID 接入凭证）'
        }
      }

      const config = await readMcpConfig()
      const entry = config.servers[SERVER_NAME]
      if (!entry) {
        return {
          ok: false,
          installed: false,
          appId,
          secretSet: false,
          secretTail: '',
          error: '还没安装 QQ 机器人插件，请先到插件市场安装后再填凭据'
        }
      }

      // 密钥留空 = 沿用已有的，避免用户只想改 AppID 时被迫重新贴一遍密钥。
      const current = entry.env ?? {}
      const nextSecret = secret || current.QQ_BOT_APP_SECRET || ''
      if (!nextSecret) {
        return {
          ok: false,
          installed: true,
          appId,
          secretSet: false,
          secretTail: '',
          error: 'AppSecret 不能为空'
        }
      }

      entry.env = { ...current, QQ_BOT_APP_ID: appId, QQ_BOT_APP_SECRET: nextSecret }
      config.servers[SERVER_NAME] = entry
      await writeFile(configPath(), JSON.stringify(config, null, 2), 'utf-8')

      // env 只在进程启动时读取：改完必须重启这一个 server 才生效。
      mcpManager.detach(SERVER_NAME)
      const attached = await mcpManager.attach(SERVER_NAME, entry)

      return {
        ok: true,
        installed: true,
        appId,
        secretSet: true,
        secretTail: nextSecret.slice(-4),
        error: attached.ok ? undefined : `凭据已保存，但服务未能启动：${attached.error ?? '未知原因'}`
      }
    }
  )
}
