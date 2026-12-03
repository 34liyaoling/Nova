/**
 * 本机路径的唯一来源。
 *
 * <p>规则本体在 {@link novaPathRules}（纯函数、可单测），这里只负责注入
 * Electron 的 userData 根目录与用户 home 目录。任何需要拼路径的模块都应走这里，
 * 禁止自己拼（C5 / D2）。</p>
 *
 * <p>两类根：</p>
 * <ul>
 *   <li><b>新布局</b>（`~/.nova`）：插件、配置、缓存、日志的唯一落点；</li>
 *   <li><b>旧布局</b>（`%APPDATA%/nova`）：P2 迁移期只读兼容，迁移完成后可移除。</li>
 * </ul>
 */
import { app } from 'electron'
import { mkdirSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import {
  cacheDir,
  deviceIdFile,
  legacyDeviceIdFile,
  legacyMarketCacheDir,
  legacyMcpConfigFile,
  legacyPluginsDir,
  legacyTenantConfigFile,
  logsDir,
  marketCacheDir,
  mcpStateDir,
  memoryDir,
  pluginDataDir,
  pluginsDir,
  stateFile,
  tenantConfigDir,
  tenantConfigFile,
  type TenantContext
} from './novaPathRules'

/** 新布局根：`~/.nova`（与安装包位置无关，卸载应用后用户数据仍在）。 */
export function novaRoot(): string {
  return join(homedir(), '.nova')
}

/** Electron 的 userData 根（旧布局所在处，也用于窗口/日志等应用自身状态）。 */
export function userDataDir(): string {
  return app.getPath('userData')
}

// ── 设备级 ────────────────────────────────────────────────────────────

/** `~/.nova/state/device-id` */
export function deviceIdPath(): string {
  return deviceIdFile(novaRoot())
}

/** 旧设备标识 `<userData>/device-id`（首次启动时复制到新位置）。 */
export function legacyDeviceIdPath(): string {
  return legacyDeviceIdFile(userDataDir())
}

/**
 * 会话图片的本地副本目录：`~/.nova/images/<conversationId>/`。
 *
 * <p>为什么留一份：历史轮次的图片不随上下文重发，模型按 read_file 读的就是这里；
 * 同时它也是对象存储不可用时的本机兜底（用户自己电脑上的图不依赖云端）。</p>
 *
 * <p>放到 {@code ~/.nova} 而不是 userData：与插件、记忆、状态文件同一套「卸载不丢」语义。</p>
 */
export function conversationImagesDir(conversationId: number): string {
  return join(novaRoot(), 'images', String(conversationId))
}

/** `~/.nova/cache` */
export function cacheRoot(): string {
  return cacheDir(novaRoot())
}

/** `~/.nova/cache/market`：插件包缓存（跨账号共享）。 */
export function marketCacheRoot(): string {
  return marketCacheDir(novaRoot())
}

/** `~/.nova/cache/bin`：按平台二进制缓存（内容寻址 `<sha256>/`，跨账号共享）。 */
export function binaryCacheRoot(): string {
  return join(cacheRoot(), 'bin')
}

/** 旧缓存 `<userData>/market-cache`（只读复用，P2 迁移后移除）。 */
export function legacyMarketCacheRoot(): string {
  return legacyMarketCacheDir(userDataDir())
}

/** `~/.nova/logs` */
export function logsRoot(): string {
  return logsDir(novaRoot())
}

// ── 账号级 ────────────────────────────────────────────────────────────

/** `~/.nova/plugins/<uid>/<device>`：插件文件根。 */
export function pluginRoot(t: TenantContext): string {
  return pluginsDir(novaRoot(), t)
}

/** 旧插件根 `<userData>/market/<uid>/<device>`（只读兼容，P2 迁移后移除）。 */
export function legacyPluginRoot(t: TenantContext): string {
  return legacyPluginsDir(userDataDir(), t)
}

/** `~/.nova/plugin-data/<uid>/<device>` */
export function pluginDataRoot(t: TenantContext): string {
  return pluginDataDir(novaRoot(), t)
}

/** `~/.nova/config/<uid>/<device>/plugin-config.json` */
export function pluginConfigFile(t: TenantContext): string {
  return tenantConfigFile(novaRoot(), t)
}

/** `~/.nova/config/<uid>/<device>/installed-plugins.json`：本机安装索引（非权威）。 */
export function installedPluginsFile(t: TenantContext): string {
  return join(tenantConfigDir(novaRoot(), t), 'installed-plugins.json')
}

/** 旧账号配置 `<userData>/config/<uid>/<device>/plugin-config.json`（P0 位置）。 */
export function legacyPluginConfigFile(t: TenantContext): string {
  return legacyTenantConfigFile(userDataDir(), t)
}

/** `~/.nova/mcps/<uid>/<device>`：MCP 连接状态。 */
export function mcpStateRoot(t: TenantContext): string {
  return mcpStateDir(novaRoot(), t)
}

/** `~/.nova/memory/<uid>`：记忆缓存。 */
export function memoryRoot(userId: number): string {
  return memoryDir(novaRoot(), userId)
}

/** `~/.nova/state/<uid>.json`：账号级状态文件。 */
export function userStateFile(userId: number): string {
  return stateFile(novaRoot(), userId)
}

/** 旧版整机配置 `<userData>/mcp.json`（首次登录时只读继承）。 */
export function legacyMcpConfigPath(): string {
  return legacyMcpConfigFile(userDataDir())
}

// ── 目录骨架 ─────────────────────────────────────────────────────────

/**
 * 启动时建设备级目录（不需要登录）。
 *
 * <p>账号级目录一律不在这里建：登录前没有 uid/device，提前建只会留下无主目录。</p>
 */
export function ensureDeviceLayout(): void {
  for (const dir of [novaRoot(), join(novaRoot(), 'state'), cacheRoot(), logsRoot()]) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      // 建不出来不阻断启动：后续按需失败，扫目录对缺失本就容错。
    }
  }
}

/** 登录后建账号级目录骨架（切号时各账号独立，互不可见）。 */
export function ensureTenantLayout(t: TenantContext): void {
  const dirs = [
    pluginRoot(t),
    pluginDataRoot(t),
    dirname(pluginConfigFile(t)),
    mcpStateRoot(t),
    memoryRoot(t.userId)
  ]
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      // 同上：失败不阻断登录，安装/读取时再报具体错误。
    }
  }
}
