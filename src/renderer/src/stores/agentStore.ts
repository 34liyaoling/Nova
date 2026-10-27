import { create } from 'zustand'
import type { AgentDefinition } from '@shared/types'

/**
 * 已安装市场专家的客户端缓存。
 *
 * <p>专家定义存在用户本地（按 user × device 隔离），服务端读不到；因此登录后扫一次，
 * 聊天时从这里取，随 SendMessageRequest.agents 上行。</p>
 */
interface AgentState {
  agents: AgentDefinition[]
  scanning: boolean
  error: string | null
  scan: (userId?: number | null) => Promise<void>
  reset: () => void
}

export const useAgentStore = create<AgentState>((set) => ({
  agents: [],
  scanning: false,
  error: null,

  scan: async (userId) => {
    if (typeof userId !== 'number' || !Number.isInteger(userId) || userId <= 0) {
      set({ agents: [], scanning: false, error: null })
      return
    }
    if (!window.nova?.plugins?.scanAgents) {
      set({ agents: [], scanning: false, error: null })
      return
    }
    set({ scanning: true, error: null })
    try {
      const res = await window.nova.plugins.scanAgents(userId)
      if (!res.ok) {
        set({ agents: [], scanning: false, error: res.error ?? '专家扫描失败' })
        return
      }
      set({ agents: res.agents ?? [], scanning: false })
    } catch (e) {
      set({ agents: [], scanning: false, error: e instanceof Error ? e.message : '专家扫描失败' })
    }
  },

  reset: () => set({ agents: [], scanning: false, error: null }),
}))
