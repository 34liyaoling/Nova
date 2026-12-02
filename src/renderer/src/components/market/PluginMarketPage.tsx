import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, Globe, Plus, RefreshCw, Search, Trash2 } from 'lucide-react'
import { Spinner, Tabs, showToast } from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'
import { useSkillStore } from '@/stores/skillStore'
import { useAgentStore } from '@/stores/agentStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { usePluginInstallStore } from '@/stores/pluginInstallStore'
import { describeLoadError } from '@/services/api'
import { loadMcpTools } from '@/services/mcp'
import {
  addMarketSource,
  getInstalledPlugins,
  getMarketSources,
  getPluginCatalog,
  getPluginDetail,
  installPlugin,
  removeMarketSource,
  uninstallPlugin,
  type MarketSourceItem
} from '@/services/plugins'
import { cn } from '@/utils/cn'
import { isUpdateAvailable } from '@shared/version'
import type { PluginCatalogItem, PluginType } from '@shared/types'
import { MARKET_TABS, iconFor } from './marketData'

/** 只接受 https；返回展示用域名，非法时 null。 */
function httpsHostOf(raw: string): string | null {
  try {
    const url = new URL(raw.trim())
    return url.protocol === 'https:' ? url.host : null
  } catch {
    return null
  }
}

/**
 * 插件市场 —— 替换主画布整页展示（不是弹窗）。
 *
 * 目录来自后端 plugin_catalog（全局），安装状态按 user × device 隔离：
 * 同一台电脑换账号、同一账号换设备，看到的「已添加」都不同。
 *
 * 安装链路：取 manifest → 主进程下载/校验/落盘 → 再写 DB 安装关系。
 * 技能落 ~/.nova/plugins/<userId>/<deviceId>/skills 并被技能扫描纳入；
 * MCP 写账号配置（plugin-config.json）后热重载；专家的定义先落盘（执行链路待接入）。
 */
export function PluginMarketPage(): JSX.Element {
  const closeMarket = useWorkspaceStore((s) => s.closeMarket)
  const projectPath = useWorkspaceStore((s) => s.projectPath)
  const user = useAuthStore((s) => s.user)
  // 市场专家总开关：关闭时“专家”分区从页签与目录里一并消失。
  const marketAgentEnabled = useAgentStore((s) => s.enabled)

  const [tab, setTab] = useState<PluginType>('skill')
  const [query, setQuery] = useState('')
  const [catalog, setCatalog] = useState<PluginCatalogItem[]>([])
  const [installed, setInstalled] = useState<Set<string>>(() => new Set())
  const [installedVersions, setInstalledVersions] = useState<Map<string, string>>(
    () => new Map()
  )
  const [pendingMcp, setPendingMcp] = useState<PluginCatalogItem | null>(null)
  const [removedInstalled, setRemovedInstalled] = useState<
    Array<{ pluginId: string; name: string; type?: PluginType; displayName?: string }>
  >([])
  const [cleanupBusy, setCleanupBusy] = useState(false)
  // 安装中状态放在全局 store：切到别的页面再回来仍显示「正在安装」
  // （刷新导致的整页重载由主进程任务表兜底，见下方 effect）。
  const busyIds = usePluginInstallStore((s) => s.busy)
  const beginInstall = usePluginInstallStore((s) => s.begin)
  const endInstall = usePluginInstallStore((s) => s.end)
  const syncRunningInstalls = usePluginInstallStore((s) => s.syncRunning)
  const [marketPanelOpen, setMarketPanelOpen] = useState(false)
  const [sources, setSources] = useState<MarketSourceItem[]>([])
  const [sourceUrl, setSourceUrl] = useState('')
  const [pendingSource, setPendingSource] = useState<{ url: string; host: string } | null>(null)
  const [sourceBusy, setSourceBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const visibleTabs = marketAgentEnabled
    ? MARKET_TABS
    : MARKET_TABS.filter((t) => t.value !== 'agent')
  const activeTab = visibleTabs.find((t) => t.value === tab) ?? visibleTabs[0]

  // 开关切到关闭时，若当前停在专家页签，退回技能页，避免请求空的 agent 目录。
  useEffect(() => {
    if (!marketAgentEnabled && tab === 'agent') setTab('skill')
  }, [marketAgentEnabled, tab])

  const loadCatalog = useCallback(async (type: PluginType): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      setCatalog(await getPluginCatalog(type))
    } catch (e) {
      setCatalog([])
      setError(describeLoadError(e, '插件目录加载失败，请稍后重试'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadCatalog(tab)
  }, [tab, loadCatalog])

  // 已安装列表按「当前账号 + 当前设备」拉取；切账号时重新拉，登出则清空。
  useEffect(() => {
    const userId = user?.userId
    if (!userId) {
      setInstalled(new Set())
      setInstalledVersions(new Map())
      setRemovedInstalled([])
      return
    }
    let alive = true
    void getInstalledPlugins()
      .then((rows) => {
        if (!alive) return
        const active = rows.filter((r) => r.status === 'installed')
        setInstalled(new Set(active.map((r) => r.pluginId)))
        setInstalledVersions(new Map(active.map((r) => [r.pluginId, r.version])))
        setRemovedInstalled(
          active
            .filter((r) => r.lifecycle === 'removed')
            .map((r) => ({
              pluginId: r.pluginId,
              name: r.name ?? r.pluginId,
              type: r.type,
              displayName: r.displayName
            }))
        )
        // DB 是权威：用服务端列表修复本机 installed-plugins.json（非权威索引）。
        void window.nova?.plugins
          ?.syncIndex?.({
            userId,
            installed: active.map((r) => ({ pluginId: r.pluginId, version: r.version }))
          })
          .then((res) => {
            if (res?.removed?.length) {
              console.info('[market] 本机索引已按服务端清理:', res.removed)
            }
          })
          .catch((e) => console.warn('[market] 本机索引同步失败:', e))
        // 跨设备一致性：DB 已卸载但本机还有记录的插件，清理本机文件与配置。
        void window.nova?.plugins
          ?.reconcileLocal?.({ userId, installed: active.map((r) => r.pluginId) })
          .then((res) => {
            if (!alive || !res?.removed?.length) return
            console.info('[market] 已清理本机残留:', res.removed)
            void useSkillStore.getState().scan(projectPath, userId)
            if (marketAgentEnabled) void useAgentStore.getState().scan(userId)
            void loadMcpTools()
          })
          .catch((e) => console.warn('[market] 本机残留清理失败:', e))
      })
      .catch((e) => {
        // 安装态加载失败不阻塞目录浏览：只在控制台留痕，卡片按「未安装」展示。
        console.warn('[market] 已安装列表加载失败:', e)
      })
    return () => {
      alive = false
    }
  }, [user?.userId])

  // ── 安装任务恢复与对账（刷新 / 切页回来） ──────────────────────────────
  //
  // 安装拆成「主进程落盘 → 渲染层写账号库」两段，刷新会打断第二段：文件装好了、
  // DB 却没有记录，界面看着像从没点过。主进程登记了任务，这里在挂载时问一次：
  //  · running → 恢复「正在安装」并每 1.5s 轮询到结束；
  //  · done    → 结束忙碌态，并检查账号库有没有漏写，漏了就补一条（接口幂等）。
  // 已处理过的任务按键去重，避免切回页面时反复补写/弹提示。
  const handledTasksRef = useRef<Set<string>>(new Set())
  const catalogRef = useRef<PluginCatalogItem[]>([])
  catalogRef.current = catalog

  useEffect(() => {
    const userId = user?.userId
    const bridge = window.nova?.plugins
    if (!userId || !bridge?.getInstallState) return
    let alive = true
    let timer: number | null = null

    const adoptFinished = async (pluginId: string): Promise<void> => {
      endInstall(pluginId)
      try {
        const rows = await getInstalledPlugins()
        const inDb = rows.some((r) => r.pluginId === pluginId && r.status === 'installed')
        // 正常路径（切页期间装完）：渲染层的写库那一段也跑完了，列表刷新自会看到它。
        if (inDb) return
        // 刷新打断的路径：本机文件已落盘、账号库没记录 —— 补写一条（接口幂等）。
        await installPlugin(pluginId)
        const fresh = await getInstalledPlugins()
        if (!alive) return
        const active = fresh.filter((r) => r.status === 'installed')
        setInstalled(new Set(active.map((r) => r.pluginId)))
        setInstalledVersions(new Map(active.map((r) => [r.pluginId, r.version])))
        const item = catalogRef.current.find((c) => c.id === pluginId)
        if (item) {
          // 安装是在页面外完成的：把对应的加载器（技能/MCP/专家）重新扫一遍
          await useSkillStore
            .getState()
            .scan(useWorkspaceStore.getState().projectPath, userId)
          if (item.type === 'mcp') await loadMcpTools()
          if (item.type === 'agent' && marketAgentEnabled) {
            await useAgentStore.getState().scan(userId)
          }
        }
      } catch (e) {
        console.warn('[market] 安装任务对账失败:', e)
      }
    }

    const tick = async (): Promise<void> => {
      const state = await bridge.getInstallState(userId)
      if (!alive || !state?.ok) return
      const tasks = state.tasks ?? []
      syncRunningInstalls(
        tasks.filter((t) => t.status === 'running').map((t) => t.pluginId)
      )
      for (const task of tasks) {
        if (task.status === 'running') continue
        const key = `${task.pluginId}:${task.status}:${task.finishedAt ?? 0}`
        if (handledTasksRef.current.has(key)) continue
        handledTasksRef.current.add(key)
        if (task.status === 'done') {
          void adoptFinished(task.pluginId)
        } else {
          endInstall(task.pluginId)
        }
      }
      if (alive && tasks.some((t) => t.status === 'running')) {
        timer = window.setTimeout(() => void tick(), 1500)
      }
    }

    void tick()
    return () => {
      alive = false
      if (timer != null) window.clearTimeout(timer)
    }
    // 只跟着账号走：目录/路径变化不该重跑这套任务恢复逻辑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.userId])

  // 第三方市场源（按账号）：登录后加载；登出清空。
  useEffect(() => {
    if (!user?.userId) {
      setSources([])
      return
    }
    let alive = true
    void getMarketSources()
      .then((rows) => {
        if (alive) setSources(rows)
      })
      .catch((e) => console.warn('[market] 市场源加载失败:', e))
    return () => {
      alive = false
    }
  }, [user?.userId])

  const items = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return catalog
    return catalog.filter((item) =>
      [item.displayName, item.name, item.author, item.description, item.category]
        .join(' ')
        .toLowerCase()
        .includes(keyword)
    )
  }, [catalog, query])

  const installedInTab = catalog.filter((item) => installed.has(item.id)).length

  /** 安装/卸载后刷新对应加载器：技能重扫、MCP 重拉工具清单、专家重扫定义。 */
  const refreshLoader = async (type: PluginType): Promise<void> => {
    if (type === 'skill') {
      await useSkillStore.getState().scan(projectPath, user?.userId ?? null)
    } else if (type === 'mcp') {
      await loadMcpTools()
    } else if (type === 'agent' && marketAgentEnabled) {
      await useAgentStore.getState().scan(user?.userId ?? null)
    }
  }

  /** 真正的安装链路（已被 MCP 确认框与普通安装复用）。 */
  const installCatalogItem = async (item: PluginCatalogItem): Promise<void> => {
    if (!user) throw new Error('请先登录后再安装插件')
    const bridge = window.nova?.plugins
    const detail = await getPluginDetail(item.id)
    if (bridge) {
      const local = await bridge.install({
        userId: user.userId,
        pluginId: item.id,
        version: item.version,
        name: item.name,
        manifest: detail.manifest
      })
      if (!local.ok) throw new Error(local.error || '安装失败')
      if (local.error) {
        // 配置已写但 server 未启动：如实提示，不当作成功。
        showToast('warning', local.error)
      }
    }
    // 落库（user × device）。失败则回滚本机文件，保持两端口径一致。
    try {
      await installPlugin(item.id)
    } catch (e) {
      if (bridge) {
        await bridge.uninstall({
          userId: user.userId,
          pluginId: item.id,
          name: item.name,
          kind: item.type
        })
      }
      throw e
    }
    setInstalled((prev) => new Set(prev).add(item.id))
    setInstalledVersions((prev) => {
      const next = new Map(prev)
      next.set(item.id, item.version)
      return next
    })
    await refreshLoader(item.type)
    showToast('success', `已添加 ${item.displayName}`)
  }

  const handleToggle = async (item: PluginCatalogItem): Promise<void> => {
    if (!user) {
      showToast('info', '请先登录后再安装插件')
      return
    }
    if (busyIds.has(item.id)) return

    const added = installed.has(item.id)
    // MCP 会启动本地进程：安装前必须展示发布者与来源并二次确认（P6）。
    if (!added && item.type === 'mcp') {
      setPendingMcp(item)
      return
    }

    beginInstall(item.id)
    try {
      if (added) {
        // 先落库（权威状态），再清本机文件/配置；本机清理失败只提示，不回滚状态。
        await uninstallPlugin(item.id)
        if (window.nova?.plugins) {
          const local = await window.nova.plugins.uninstall({
            userId: user.userId,
            pluginId: item.id,
            name: item.name,
            kind: item.type
          })
          if (!local.ok) {
            showToast('error', `已从账号移除，但本机清理失败：${local.error ?? '未知原因'}`)
          }
        }
        setInstalled((prev) => {
          const next = new Set(prev)
          next.delete(item.id)
          return next
        })
        setInstalledVersions((prev) => {
          const next = new Map(prev)
          next.delete(item.id)
          return next
        })
        await refreshLoader(item.type)
        showToast('info', `已移除 ${item.displayName}`)
      } else {
        await installCatalogItem(item)
      }
    } catch (e) {
      showToast(
        'error',
        describeLoadError(e, added ? '移除失败，请稍后重试' : '添加失败，请稍后重试')
      )
    } finally {
      endInstall(item.id)
    }
  }

  /** MCP 确认框的「确认安装」。 */
  const confirmInstallMcp = async (): Promise<void> => {
    const item = pendingMcp
    if (!item) return
    setPendingMcp(null)
    beginInstall(item.id)
    try {
      await installCatalogItem(item)
    } catch (e) {
      showToast('error', describeLoadError(e, '添加失败，请稍后重试'))
    } finally {
      endInstall(item.id)
    }
  }

  /** 清理「已被下架但仍安装」的插件：先服务端软删，再清本机文件。 */
  const cleanupRemovedInstalled = async (): Promise<void> => {
    if (!user || removedInstalled.length === 0 || cleanupBusy) return
    setCleanupBusy(true)
    const ids = removedInstalled.map((e) => e.pluginId)
    try {
      for (const entry of removedInstalled) {
        await uninstallPlugin(entry.pluginId)
        if (entry.type) {
          await window.nova?.plugins?.uninstall({
            userId: user.userId,
            pluginId: entry.pluginId,
            name: entry.name,
            kind: entry.type
          })
        }
      }
      setInstalled((prev) => {
        const next = new Set(prev)
        ids.forEach((id) => next.delete(id))
        return next
      })
      setInstalledVersions((prev) => {
        const next = new Map(prev)
        ids.forEach((id) => next.delete(id))
        return next
      })
      setRemovedInstalled([])
      await useSkillStore.getState().scan(projectPath, user.userId)
      if (marketAgentEnabled) await useAgentStore.getState().scan(user.userId)
      await loadMcpTools()
      showToast('success', `已清理 ${ids.length} 个已下架插件`)
    } catch (e) {
      showToast('error', describeLoadError(e, '清理已下架插件失败，请稍后重试'))
    } finally {
      setCleanupBusy(false)
    }
  }

  /** 打开来源仓库（主进程只放行 https + 白名单）。 */
  const openSource = async (url?: string): Promise<void> => {
    if (!url) return
    const res = await window.nova?.app?.openExternal?.(url)
    if (!res || !res.ok) {
      showToast('error', res?.error ?? '无法打开该链接')
    }
  }

  /** 第一步：只解析并展示域名，真正的拉取在用户二次确认后发生。 */
  const openSourceConfirm = (): void => {
    if (!user) {
      showToast('info', '请先登录后再添加市场')
      return
    }
    const host = httpsHostOf(sourceUrl)
    if (!host) {
      showToast('error', '请输入 https 开头的市场索引地址')
      return
    }
    setPendingSource({ url: sourceUrl.trim(), host })
  }

  const confirmAddSource = async (): Promise<void> => {
    if (!pendingSource) return
    setSourceBusy(true)
    try {
      const added = await addMarketSource(pendingSource.url)
      setSources((prev) => {
        const rest = prev.filter((s) => s.id !== added.id)
        return [...rest, added]
      })
      setPendingSource(null)
      setSourceUrl('')
      showToast('success', `已添加市场 ${added.host}（${added.entryCount} 个条目）`)
      await loadCatalog(tab)
    } catch (e) {
      showToast('error', describeLoadError(e, '添加市场失败，请确认地址可访问且索引格式正确'))
    } finally {
      setSourceBusy(false)
    }
  }

  const handleRemoveSource = async (source: MarketSourceItem): Promise<void> => {
    if (!user) return
    if (
      !window.confirm(
        `移除市场 ${source.host}？\n其条目会从目录中移除，本机已安装的对应插件会一并清理。`
      )
    ) {
      return
    }
    setSourceBusy(true)
    try {
      const result = await removeMarketSource(source.id)
      // 服务端已软删安装关系；本机文件与 MCP 配置在这里清理。
      for (const entry of result.removed ?? []) {
        await window.nova?.plugins?.uninstall({
          userId: user.userId,
          pluginId: entry.pluginId,
          name: entry.name,
          kind: entry.kind
        })
      }
      setSources((prev) => prev.filter((s) => s.id !== source.id))
      showToast('info', `已移除市场 ${source.host}`)
      await loadCatalog(tab)
      const rows = await getInstalledPlugins().catch(() => [])
      const active = rows.filter((r) => r.status === 'installed')
      setInstalled(new Set(active.map((r) => r.pluginId)))
      setInstalledVersions(new Map(active.map((r) => [r.pluginId, r.version])))
    } catch (e) {
      showToast('error', describeLoadError(e, '移除市场失败，请稍后重试'))
    } finally {
      setSourceBusy(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* ── Header：返回 + 标题 + 搜索 + 分区页签 ──────────────────────── */}
      <header className="shrink-0 px-8 pt-6">
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0">
            <button
              type="button"
              onClick={closeMarket}
              className="-ml-1 flex items-center gap-1 rounded-md px-1 py-0.5 text-[12px] text-muted-foreground transition-colors duration-fast ease-standard hover:text-foreground"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回任务
            </button>
            <h1 className="mt-3 font-serif text-[22px] font-semibold leading-7 text-foreground">
              插件市场
            </h1>
            <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{activeTab.hint}</p>
          </div>

          <div className="mt-1 flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setMarketPanelOpen((v) => !v)}
              aria-expanded={marketPanelOpen}
              className={cn(
                'inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[12px]',
                'transition-colors duration-fast ease-standard hover:bg-accent/60',
                marketPanelOpen ? 'bg-accent/60 text-foreground' : 'bg-card text-muted-foreground'
              )}
            >
              <Globe className="h-3.5 w-3.5" />
              市场源
            </button>
            <div className="relative w-[248px]">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  marketAgentEnabled ? '搜索技能、专家或 MCP 服务' : '搜索技能或 MCP 服务'
                }
                spellCheck={false}
                className={cn(
                  'h-9 w-full rounded-lg border border-border bg-surface-sunken pl-9 pr-3 text-[13px] text-foreground',
                  'placeholder:text-muted-foreground/70',
                  'outline-none transition-colors duration-fast ease-standard focus:border-border-strong focus:bg-card'
                )}
              />
            </div>
          </div>
        </div>

        <Tabs
          className="mt-5"
          tabs={visibleTabs.map((t) => ({ label: t.label, value: t.value }))}
          value={tab}
          onChange={(value) => setTab(value as PluginType)}
        />
      </header>

      {removedInstalled.length > 0 && (
        <div className="mx-8 mt-4 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3">
          <div className="text-[12px] leading-5 text-foreground">
            有 {removedInstalled.length} 个已安装插件已被下架：
            {removedInstalled
              .map((e) => e.displayName || e.name)
              .slice(0, 4)
              .join('、')}
            {removedInstalled.length > 4 ? ' 等' : ''}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            它们不会再更新，建议清理本机文件与配置。
          </div>
          <button
            type="button"
            onClick={() => void cleanupRemovedInstalled()}
            disabled={cleanupBusy}
            className="mt-2 inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-[11px] text-foreground hover:bg-accent disabled:opacity-60"
          >
            {cleanupBusy ? '清理中…' : '一键清理'}
          </button>
        </div>
      )}

      {marketPanelOpen && (
        <div className="mx-8 mt-4 rounded-xl border border-border bg-card p-4">
          <div className="text-[13px] font-medium text-foreground">第三方市场源</div>
          <div className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
            只接受 https 索引地址。目录内容由市场所有者提供，不受 Nova 官方审核；添加前请确认来源可信。
          </div>

          {user ? (
            <>
              <div className="mt-3 flex gap-2">
                <input
                  type="url"
                  value={sourceUrl}
                  onChange={(e) => setSourceUrl(e.target.value)}
                  placeholder="https://example.com/marketplace/index.json"
                  spellCheck={false}
                  className={cn(
                    'h-9 flex-1 rounded-lg border border-border bg-surface-sunken px-3 text-[12px] text-foreground',
                    'placeholder:text-muted-foreground/70 outline-none focus:border-border-strong focus:bg-card'
                  )}
                />
                <button
                  type="button"
                  onClick={openSourceConfirm}
                  disabled={sourceBusy || !sourceUrl.trim()}
                  className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg bg-foreground px-3 text-[12px] font-medium text-background disabled:opacity-60"
                >
                  <Plus className="h-3.5 w-3.5" />
                  添加
                </button>
              </div>

              {pendingSource && (
                <div className="mt-3 rounded-lg border border-border bg-surface-sunken p-3 text-[12px] leading-5">
                  <div className="text-foreground">
                    将添加 <span className="font-semibold">{pendingSource.host}</span> 的市场索引。
                  </div>
                  <div className="mt-1 text-muted-foreground">
                    该市场的内容不受 Nova 官方审核，安装的插件仍运行在本机隔离目录。
                  </div>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      onClick={() => void confirmAddSource()}
                      disabled={sourceBusy}
                      className="inline-flex h-7 items-center rounded-md bg-foreground px-2.5 text-[11px] font-medium text-background disabled:opacity-60"
                    >
                      {sourceBusy ? '添加中…' : '确认添加'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingSource(null)}
                      disabled={sourceBusy}
                      className="inline-flex h-7 items-center rounded-md border border-border px-2.5 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}

              <div className="mt-3 space-y-2">
                {sources.length === 0 ? (
                  <div className="text-[11px] text-muted-foreground">尚未添加任何市场源</div>
                ) : (
                  sources.map((source) => (
                    <div
                      key={source.id}
                      className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[12px] text-foreground">
                          {source.host}
                          {source.owner ? ` · ${source.owner}` : ''}
                        </div>
                        <div className="truncate text-[10px] text-muted-foreground">
                          {source.url} · {source.entryCount} 条
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRemoveSource(source)}
                        disabled={sourceBusy}
                        title="移除该市场"
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-60"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          ) : (
            <div className="mt-3 text-[11px] text-muted-foreground">登录后可添加市场源</div>
          )}
        </div>
      )}

      {/* MCP 安装前确认：会启动本地进程，必须展示发布者与来源。 */}
      {pendingMcp && (
        <div className="mx-8 mt-4 rounded-xl border border-border bg-card p-4">
          <div className="text-[13px] font-medium text-foreground">
            安装 MCP：{pendingMcp.displayName}
          </div>
          <div className="mt-1 text-[12px] leading-5 text-muted-foreground">
            这是一个本地 MCP server，安装后会在你的电脑上启动一个进程并暴露工具给模型。
          </div>
          <div className="mt-2 space-y-1 text-[12px]">
            <div>
              发布者：<span className="text-foreground">{pendingMcp.publisher || pendingMcp.author || '未声明'}</span>
              {pendingMcp.verified ? ' · 已校验' : ' · 未校验'}
            </div>
            <div>
              来源：
              <span className="text-foreground">
                {pendingMcp.source === 'index'
                  ? '官方索引'
                  : pendingMcp.source && pendingMcp.source !== 'manual'
                    ? pendingMcp.source
                    : 'Nova 目录'}
              </span>
            </div>
            {pendingMcp.sourceRepo && (
              <div className="truncate">
                仓库：<span className="text-foreground">{pendingMcp.sourceRepo}</span>
              </div>
            )}
          </div>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={() => void confirmInstallMcp()}
              disabled={busyIds.has(pendingMcp.id)}
              className="inline-flex h-8 items-center rounded-md bg-foreground px-3 text-[12px] font-medium text-background disabled:opacity-60"
            >
              确认安装
            </button>
            <button
              type="button"
              onClick={() => setPendingMcp(null)}
              className="inline-flex h-8 items-center rounded-md border border-border px-3 text-[12px] text-muted-foreground hover:text-foreground"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* ── 卡片网格：整块独立滚动，页签与搜索框固定 ────────────────── */}
      <div className="min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-5">
        <div className="mb-3 flex items-center justify-between text-[11px] text-muted-foreground">
          <span>{items.length} 个条目</span>
          <span>
            {installedInTab} 个已添加
            {user ? '' : ' · 登录后可安装'}
          </span>
        </div>

        {error ? (
          <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
            <span className="text-[13px] text-foreground">插件目录加载失败</span>
            <span className="max-w-[420px] text-[12px] text-muted-foreground">{error}</span>
            <button
              type="button"
              onClick={() => void loadCatalog(tab)}
              className="mt-1 inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs text-foreground shadow-elevation-1 transition-colors hover:bg-accent/60"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重试
            </button>
          </div>
        ) : loading && catalog.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-20 text-[12px] text-muted-foreground">
            <Spinner size="sm" />
            正在加载插件目录…
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 py-20 text-center">
            <span className="text-[13px] text-foreground">没有匹配的条目</span>
            <span className="text-[12px] text-muted-foreground">
              换个关键词试试，或清空搜索框查看全部
            </span>
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(264px,1fr))] gap-4">
            {items.map((item) => {
              const Icon = iconFor(item.id, item.type)
              const added = installed.has(item.id)
              const busy = busyIds.has(item.id)
              const installedVersion = installedVersions.get(item.id)
              const outdated =
                added && !!installedVersion && isUpdateAvailable(installedVersion, item.version)
              return (
                <article
                  key={item.id}
                  className={cn(
                    'flex min-h-[164px] flex-col rounded-xl border border-border bg-card p-4',
                    'transition-colors duration-fast ease-standard',
                    'hover:border-border-strong hover:bg-accent/30'
                  )}
                >
                  <div className="flex items-start gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface-sunken text-foreground">
                      <Icon className="h-5 w-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <h2 className="truncate text-[14px] font-semibold leading-5 text-foreground">
                          {item.displayName}
                        </h2>
                        {item.official && (
                          <span className="shrink-0 rounded bg-foreground/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                            官方
                          </span>
                        )}
                        {item.source && item.source !== 'manual' && (
                          <span
                            className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                            title={`来源：${item.source}`}
                          >
                            {item.source === 'index' ? '索引' : item.source}
                          </span>
                        )}
                        {item.status === 'deprecated' && (
                          <span
                            className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400"
                            title="该插件已停止维护，仍可安装但不再更新"
                          >
                            已弃用
                          </span>
                        )}
                        {outdated && (
                          <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-400">
                            可更新
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="min-w-0 truncate">
                          {item.author}
                          {item.license ? ` · ${item.license}` : ''}
                        </span>
                        {item.sourceRepo && (
                          <button
                            type="button"
                            onClick={() => void openSource(item.sourceRepo)}
                            className="shrink-0 underline-offset-2 hover:text-foreground hover:underline"
                          >
                            来源
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  <p className="mt-3 line-clamp-2 text-[12px] leading-5 text-muted-foreground">
                    {item.description}
                  </p>

                  <div className="mt-auto flex items-center justify-between gap-3 pt-4">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {item.category || item.type}
                      </span>
                      <span className="truncate text-[10px] text-muted-foreground/70">
                        {item.name} · v{item.version}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleToggle(item)}
                      aria-pressed={added}
                      disabled={busy}
                      className={cn(
                        'inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2.5 text-[11px] font-medium',
                        'transition-colors duration-fast ease-standard',
                        'disabled:opacity-60',
                        added
                          ? 'border border-border text-muted-foreground hover:bg-accent hover:text-foreground'
                          : 'bg-foreground text-background hover:opacity-90'
                      )}
                    >
                      {busy ? (
                        '处理中…'
                      ) : (
                        <>
                          {added && !outdated && <Check className="h-3 w-3" />}
                          {outdated ? '更新' : added ? '已添加' : '添加'}
                        </>
                      )}
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
