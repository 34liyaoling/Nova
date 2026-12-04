import type { JSX } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { cn } from '@/utils/cn'
import type { PluginCatalogItem } from '@shared/types'
import type { MarketSourceItem } from '@/services/plugins'

/**
 * 市场页的两块「顶部插页」：第三方市场源管理、MCP 安装前确认。
 *
 * <p>从 `PluginMarketPage.tsx`（原 903 行）搬出，**纯展示件**：不持有状态、不动 store，
 * 只把页面给的数据摆出来、把点击原样回传。原来它们夹在 470 行状态机与 400 行卡片网格
 * 之间，改一个按钮要跨过 900 行。</p>
 *
 * <p>为什么这两块能切出来、而目录加载 / 安装对账那半边没有：它们对外只有「数据 + 回调」；
 * 那半边与 store、effect 依赖表长在一起，搬走等于把依赖表也搬走 —— 那是行为风险，
 * 不是排版问题。</p>
 */

/** 第三方市场源：https 索引地址的添加 / 二次确认 / 列表 / 移除。 */
export function MarketSourcePanel({
  loggedIn,
  sources,
  sourceUrl,
  onSourceUrlChange,
  pendingHost,
  onCancelPending,
  busy,
  onRequestAdd,
  onConfirmAdd,
  onRemoveSource
}: {
  loggedIn: boolean
  sources: MarketSourceItem[]
  sourceUrl: string
  onSourceUrlChange: (next: string) => void
  /** 已解析、待用户二次确认的域名；null = 没有待确认项。 */
  pendingHost: string | null
  onCancelPending: () => void
  busy: boolean
  onRequestAdd: () => void
  onConfirmAdd: () => void
  onRemoveSource: (source: MarketSourceItem) => void
}): JSX.Element {
  return (
    <div className="mx-8 mt-4 rounded-xl border border-border bg-card p-4">
      <div className="text-[13px] font-medium text-foreground">第三方市场源</div>
      <div className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
        只接受 https 索引地址。目录内容由市场所有者提供，不受 Nova 官方审核；添加前请确认来源可信。
      </div>

      {loggedIn ? (
        <>
          <div className="mt-3 flex gap-2">
            <input
              type="url"
              value={sourceUrl}
              onChange={(e) => onSourceUrlChange(e.target.value)}
              placeholder="https://example.com/marketplace/index.json"
              spellCheck={false}
              className={cn(
                'h-9 flex-1 rounded-lg border border-border bg-surface-sunken px-3 text-[12px] text-foreground',
                'placeholder:text-muted-foreground/70 outline-none focus:border-border-strong focus:bg-card'
              )}
            />
            <button
              type="button"
              onClick={onRequestAdd}
              disabled={busy || !sourceUrl.trim()}
              className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg bg-foreground px-3 text-[12px] font-medium text-background disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" />
              添加
            </button>
          </div>

          {pendingHost && (
            <div className="mt-3 rounded-lg border border-border bg-surface-sunken p-3 text-[12px] leading-5">
              <div className="text-foreground">
                将添加 <span className="font-semibold">{pendingHost}</span> 的市场索引。
              </div>
              <div className="mt-1 text-muted-foreground">
                该市场的内容不受 Nova 官方审核，安装的插件仍运行在本机隔离目录。
              </div>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={onConfirmAdd}
                  disabled={busy}
                  className="inline-flex h-7 items-center rounded-md bg-foreground px-2.5 text-[11px] font-medium text-background disabled:opacity-60"
                >
                  {busy ? '添加中…' : '确认添加'}
                </button>
                <button
                  type="button"
                  onClick={onCancelPending}
                  disabled={busy}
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
                    onClick={() => onRemoveSource(source)}
                    disabled={busy}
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

  )
}

/** MCP 安装前确认：会启动本地进程，必须展示发布者与来源。 */
export function McpInstallConfirmPanel({
  item,
  installing,
  onConfirm,
  onCancel
}: {
  item: PluginCatalogItem
  installing: boolean
  onConfirm: () => void
  onCancel: () => void
}): JSX.Element {
  return (
    <div className="mx-8 mt-4 rounded-xl border border-border bg-card p-4">
      <div className="text-[13px] font-medium text-foreground">
        安装 MCP：{item.displayName}
      </div>
      <div className="mt-1 text-[12px] leading-5 text-muted-foreground">
        这是一个本地 MCP server，安装后会在你的电脑上启动一个进程并暴露工具给模型。
      </div>
      <div className="mt-2 space-y-1 text-[12px]">
        <div>
          发布者：<span className="text-foreground">{item.publisher || item.author || '未声明'}</span>
          {item.verified ? ' · 已校验' : ' · 未校验'}
        </div>
        <div>
          来源：
          <span className="text-foreground">
            {item.source === 'index'
              ? '官方索引'
              : item.source && item.source !== 'manual'
                ? item.source
                : 'Nova 目录'}
          </span>
        </div>
        {item.sourceRepo && (
          <div className="truncate">
            仓库：<span className="text-foreground">{item.sourceRepo}</span>
          </div>
        )}
      </div>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={onConfirm}
          disabled={installing}
          className="inline-flex h-8 items-center rounded-md bg-foreground px-3 text-[12px] font-medium text-background disabled:opacity-60"
        >
          确认安装
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="inline-flex h-8 items-center rounded-md border border-border px-3 text-[12px] text-muted-foreground hover:text-foreground"
        >
          取消
        </button>
      </div>
    </div>

  )
}
