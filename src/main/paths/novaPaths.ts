/**
 * 本机路径的唯一起点（P1 会在此基础上继续扩展）。
 *
 * <p>规则本体在 {@link novaPathRules}（纯函数、可单测），这里只负责注入
 * Electron 的 userData 根目录。任何需要拼路径的模块都应走这里，禁止自己拼。</p>
 */
import { app } from 'electron'
import {
  legacyMcpConfigFile,
  tenantConfigDir,
  tenantConfigFile,
  type TenantContext
} from './novaPathRules'

export function userDataDir(): string {
  return app.getPath('userData')
}

export function pluginConfigDir(t: TenantContext): string {
  return tenantConfigDir(userDataDir(), t)
}

export function pluginConfigFile(t: TenantContext): string {
  return tenantConfigFile(userDataDir(), t)
}

export function legacyMcpConfigPath(): string {
  return legacyMcpConfigFile(userDataDir())
}
