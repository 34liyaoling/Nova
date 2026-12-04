/**
 * 输入框草稿 —— 「这一轮没发出去，把用户写的东西还回去」。
 *
 * <p>从 `chatStore.ts` 下沉出来，理由与 `runStore.ts` 相同：`conversationStore`
 * 在回退之后要把被撤销的那条提问塞回输入框（`keepComposerDraft`），而它不该为此
 * 反向依赖 chatStore。草稿本身与「一轮怎么跑」无关，放在独立 store 里更准确。</p>
 *
 * <p>注意 `composerReset`（要求输入框清空的信号）**不在这里**：它只有 ChatInput
 * 自己消费，没有跨 store 的调用方。</p>
 */
import { create } from 'zustand'
import type { AttachmentFile, ImageAttachment } from '@shared/types'

export interface ComposerDraft {
  /** 草稿归属的会话（0 表示尚未创建会话的空态输入框）。 */
  conversationId: number
  text: string
  attachments: AttachmentFile[]
  /**
   * 已压缩待发的图片。与 text / attachments 同属「没发出去就得还回去」的内容 ——
   * 图片是用户在本地挑过、压过的，丢了比文字丢了更难受（得重挑重压）。
   */
  images?: ImageAttachment[]
  /** 写入时刻，供过期丢弃。 */
  at: number
}

/** 草稿最长保留时间：太久之前的失败不该在某个深夜突然冒回输入框。 */
export const COMPOSER_DRAFT_TTL_MS = 10 * 60 * 1000

interface ComposerStoreState {
  /** 待回填的输入框草稿；回填成功后清空，见 takeComposerDraft。 */
  composerDraft: ComposerDraft | null
  keepComposerDraft: (draft: ComposerDraft) => void
  takeComposerDraft: (conversationId: number) => ComposerDraft | null
  clearComposerDraft: () => void
}

export const useComposerStore = create<ComposerStoreState>((set, get) => ({
  composerDraft: null,

  keepComposerDraft: (draft) => set({ composerDraft: draft }),

  takeComposerDraft: (conversationId) => {
    const draft = get().composerDraft
    if (!draft) return null
    const expired = Date.now() - draft.at > COMPOSER_DRAFT_TTL_MS
    if (expired || draft.conversationId !== conversationId) {
      // 过期或不是自己的：就地作废，别让它无限期挂在全局状态里。
      if (expired) set({ composerDraft: null })
      return null
    }
    set({ composerDraft: null })
    return draft
  },

  clearComposerDraft: () => set({ composerDraft: null })
}))
