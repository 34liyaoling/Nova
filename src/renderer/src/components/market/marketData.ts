import {
  BookOpen,
  Brain,
  Bug,
  Clock,
  CodeXml,
  Film,
  FolderOpen,
  GitBranch,
  Globe,
  Lightbulb,
  ListOrdered,
  PlugZap,
  Search,
  WandSparkles,
  Wrench,
  type LucideIcon
} from 'lucide-react'
import type { PluginType } from '@shared/types'

/**
 * 插件市场的前端静态部分：分区文案与图标映射。
 *
 * 条目本身不再写死在这里 —— 已落到后端 plugin_catalog 表，由
 * `/api/plugins/catalog` 下发（见 services/plugins.ts）。前端只保留
 * 「插件 id → 图标」的展示映射，未知条目按类型回退。
 */

export const MARKET_TABS: Array<{ value: PluginType; label: string; hint: string }> = [
  { value: 'skill', label: '技能', hint: '按需加载的领域知识，扩展模型在具体任务上的做法' },
  { value: 'agent', label: '专家', hint: '预置角色与工具集；本轮可下载管理，执行链路待接入' },
  { value: 'mcp', label: '应用接入', hint: '通过 MCP 协议连接本地文件、仓库与第三方服务' }
]

/** 已知插件的图标（id 与 plugin_catalog.id 一一对应；只含第三方收录条目）。 */
const PLUGIN_ICONS: Record<string, LucideIcon> = {
  'skill.video-shotcraft': Film,
  'skill.brainstorming': Lightbulb,
  'skill.systematic-debugging': Bug,
  'agent.wshobson-code-reviewer': CodeXml,
  'agent.wshobson-debugger': Bug,
  'mcp.filesystem': FolderOpen,
  'mcp.git': GitBranch,
  'mcp.fetch': Globe,
  'mcp.memory': Brain,
  'mcp.sequential-thinking': ListOrdered,
  'mcp.time': Clock,
  'mcp.context7': BookOpen,
  'mcp.duckduckgo': Search
}

/** 目录里新增了前端还没画图标的条目时，按类型给一个中性图标。 */
const TYPE_FALLBACK_ICONS: Record<PluginType, LucideIcon> = {
  skill: WandSparkles,
  agent: Wrench,
  mcp: PlugZap
}

export function iconFor(id: string, type: PluginType): LucideIcon {
  return PLUGIN_ICONS[id] ?? TYPE_FALLBACK_ICONS[type]
}
