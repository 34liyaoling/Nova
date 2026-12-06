/**
 * 右栏视图态 —— 「用户此刻在多栏的哪一层」。
 *
 * <p>从 `chatStore` 抽出。抽出的理由不是文件太大，而是**语义不同源**：
 * chatStore 管的是「一轮对话怎么跑」（流式、审批、工具、子代理），
 * 这里管的是「右栏正在看什么」（总览 / 步骤检视 / 计划 / 变更 / 文件）。
 * 两者唯一的交集是「切会话时都要归位」，那是一次显式调用，不是共享状态。</p>
 *
 * <p>抽出后还有一个实际收益：右栏的 13 个动作不再让 chatStore 的订阅者
 * 在拖分隔条（每秒几十次 setPreviewResizing）时被卷入运行态的重渲染判定。</p>
 */
import { create } from 'zustand'
import type { FileChangeSummary } from '@shared/types'
import { STORAGE_KEYS } from '@/utils/constants'

/** 步骤在右栏的归类。与 TimelineStepData 的 kind 一一对应。 */
export type InspectedStepKind = 'thinking' | 'text' | 'agent' | 'tool'

/** 工具步骤的可检视内容。 */
export interface InspectedToolInfo {
  callId?: string
  name: string
  argumentsText?: string
  result?: string
  /** 与 ToolCallStatus 同集合；`expired` = 交互型工具等不到人、后端已按超时继续。 */
  status: 'pending' | 'executing' | 'success' | 'error' | 'cancelled' | 'expired'
  isStreaming?: boolean
}

/** 一步的可渲染内容（不含它在哪里）。 */
export interface InspectedStepData {
  kind: InspectedStepKind
  /** thinking / text 的正文。 */
  content?: string
  /** agent 步骤所属实例 id，经 agentMap 解析出节点。 */
  agentInstanceId?: string
  /** tool 步骤的调用信息。 */
  tool?: InspectedToolInfo
}

/** 右栏检视器跟随的步骤：定位标识 + 内容快照。 */
export interface InspectedStep extends InspectedStepData {
  /** 所属回合的稳定键：已落库回合取首条消息 id，流式回合固定为 'live'。 */
  runKey: string
  /** 步骤在该回合**完整步骤序列**中的序号（折叠时也是全量序号）。 */
  index: number
}

/**
 * 右栏当前展示的内容类型。
 *
 * - `hub`：**总览** —— 右栏的首页。四张域卡片（计划 / 变更 / 产物 / 子代理）各带实时数字，
 *   顶部一行搜索可直达任意产物、文件或步骤。所有下钻都从这里出发，返回也回到这里。
 *   存在理由：产物/变更/计划/子代理四个域各自都能长到几十条，直接铺平了看就是一堵墙，
 *   用户「知道有这个东西但找不到它在哪」。渐进披露（概览 → 域列表 → 单条详情）是
 *   业界一致的解法，窄栏里唯一可行的层级也就两级。
 * - `inspector`：步骤检视器 —— 跟随主叙事区里被点中的那一步；没有选中时是产物域列表。
 * - `diff`：任务结束后的文件变更 —— 「n 个文件已更改」卡片点开的 diff 视图（变更域）。
 * - `plan`：任务计划（计划域）。
 *
 * 四者互斥：点步骤切到 inspector，点变更卡片切到 diff，点计划切到 plan。
 */
export type PreviewView = 'hub' | 'inspector' | 'diff' | 'plan' | 'file'

/**
 * 右栏正在预览的文件（搜索命中的文件点开）。
 *
 * <p>与「步骤检视器」分开：检视器看的是某个工具调用的参数与结果（会话内的事件），
 * 这里看的是磁盘上此刻的内容（与哪一轮无关）。两者可以同时存在，视图类型决定看哪个。</p>
 */
export interface PreviewFile {
  /** 相对会话根目录的路径。 */
  path: string
  content: string
  /** 内容被截断时提示（超大文件只取前若干行）。 */
  truncated?: boolean
}

export interface PreviewState {
  /** 右栏检视器跟随的步骤；null = 未选中，右栏停在总览。 */
  inspectedStep: InspectedStep | null
  /** 右栏正在预览的文件；仅 previewView==='file' 时展示。 */
  previewFile: PreviewFile | null
  /** 右栏是否展开。点击步骤时会自动展开，避免「点了没反应」。 */
  previewOpen: boolean
  /** 右栏当前展示哪一类内容（步骤检视器 / 文件变更 diff）。 */
  previewView: PreviewView
  /** 右栏用户自定义宽度（px）；null = 用各视图自适应默认档。持久化在 localStorage。 */
  previewWidth: number | null
  /** 是否正在拖拽右栏分隔条（拖动中禁用宽度过渡与文本选择）。 */
  previewResizing: boolean
  /**
   * 右栏是否铺满会话主区域（展开态）。
   *
   * <p>纯 UI 状态，**不进 localStorage**：收起要回到用户拖动的宽度，展开不能污染
   * 那份宽度偏好。收起面板（折叠成 40px 轨道）时自动归位为 false。</p>
   */
  previewExpanded: boolean
  /** 右栏 diff 当前指定的轮次变更；null = 跟随 conversationStore.fileChanges（当前轮）。 */
  diffSummary: FileChangeSummary | null
  /** 右栏 diff 当前展示的轮次标识（与卡片比较，判断高亮）；null = 未指定。 */
  diffTurnKey: string | null

  /** 清空右栏选中项（切换会话时调用：选中项不再属于眼前这条路径）。 */
  clearInspectedStep: () => void
  /**
   * 选中右栏检视器跟随的步骤（null = 回到总览）。
   * 顺带展开右栏：用户点了步骤却看不到变化，是最坏的一种反馈。
   */
  inspectStep: (step: InspectedStep | null) => void
  setPreviewOpen: (open: boolean) => void
  /**
   * 切到「计划」页签并展开右栏。
   *
   * <p>计划与变更/文件预览共用同一块右栏空间（切换占用，不新增宽度）：右栏在窄窗口
   * 下本来就是挤出来的，再塞一个常驻面板会把对话压扁。</p>
   */
  openPlan: () => void
  /**
   * 回到右栏总览（首页）。
   *
   * <p>所有下钻层级的统一返回点：从中断的半成品、某一步详情、diff、计划返回时都走这里，
   * 于是「返回」这个动作在整块右栏里只有一个语义，用户不用记「我刚才是从哪进来的」。
   * 检视器选中项一并清掉，避免再进产物域时跳回旧步骤。</p>
   */
  openHub: () => void
  /** 在右栏预览一个文件（内容由调用方读好后传入）。 */
  openFilePreview: (file: PreviewFile) => void
  togglePreview: () => void
  setPreviewExpanded: (expanded: boolean) => void
  /**
   * 设定右栏自定义宽度并持久化；传 null 清除偏好、回到各视图自适应默认档
   * （分隔条双击即复位）。
   */
  setPreviewWidth: (width: number | null) => void
  /** 标记分隔条拖拽中/结束（只驱动界面反馈，不持久化）。 */
  setPreviewResizing: (resizing: boolean) => void
  /**
   * 打开右栏的文件变更 diff 视图（「n 个文件已更改」卡片点击）。
   * 顺带展开右栏 —— 点了卡片右侧却没反应是最坏的一种反馈。
   *
   * `summary` 指定要展示哪一轮的变更：每轮消息下方都有自己的卡片，
   * 点历史轮次的卡片必须展示**那一轮**的文件，不能一律回落到当前轮。
   * 不传则用 conversationStore.fileChanges（当前轮），保持原有调用方式不变。
   *
   * `turnKey` 是该轮的稳定标识（`m:<userMessageId>` / `t:<旧序数轮>` / `current`）。
   * 卡片高亮按它比较：之前用对象引用比较，而每次刷新都会新建对象，
   * 高亮必然丢失，右栏还会「钉死」在旧对象上。
   */
  openDiff: (summary?: FileChangeSummary, turnKey?: string | null) => void
  /** 退出文件变更 diff 视图，回到总览（diff 标题栏返回按钮）。只切视图态，不碰面板开合。 */
  closeDiff: () => void
}

/** 读取持久化的右栏宽度；非有限数/非正数等脏值一律按无偏好处理。 */
function readStoredPreviewWidth(): number | null {
  const raw = localStorage.getItem(STORAGE_KEYS.PREVIEW_WIDTH)
  if (raw == null) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}

export const usePreviewStore = create<PreviewState>((set) => ({
  inspectedStep: null,
  previewFile: null,
  previewOpen: true,
  // 默认落在总览：右栏打开时先给人一张「这里有什么」的地图，而不是一长串产物。
  previewView: 'hub',
  // 右栏 diff 指定展示的轮次变更；null = 跟随当前轮的 fileChanges
  diffSummary: null,
  // 右栏 diff 展示的轮次标识：卡片高亮按它比较（对象引用每次刷新都会变）
  diffTurnKey: null,
  previewWidth: readStoredPreviewWidth(),
  previewResizing: false,
  // 展开态是本机临时 UI 状态：不落盘，刷新后按用户拖动的宽度显示。
  previewExpanded: false,

  /**
   * 清空右栏选中项（切换会话时调用：选中项不再属于眼前这条路径）。
   * diff 视图同样属于「上一个会话的视图态」，一并归位 —— 否则切过去会停在
   * 一份空的文件变更面板上（变更数据随会话一起被清空）。
   */
  clearInspectedStep: () =>
    set((state) => {
      if (state.previewView === 'diff') {
        return {
          inspectedStep: null,
          previewView: 'hub',
          previewOpen: false,
          previewExpanded: false,
          // diff 指定的轮次属于上一个会话，一并归位，否则切过去仍指向旧数据
          diffSummary: null,
          diffTurnKey: null
        }
      }
      if (state.previewView === 'file') {
        // 文件预览是上一个会话目录里的磁盘内容：留着就会停在别人的文件上。
        // 面板本身不收起（用户可能马上又要点一个），只是退回总览。
        return {
          inspectedStep: null,
          previewView: 'hub',
          previewFile: null,
          diffSummary: null,
          diffTurnKey: null
        }
      }
      return { inspectedStep: null, diffSummary: null, diffTurnKey: null }
    }),

  inspectStep: (step) =>
    set({
      inspectedStep: step,
      // 没有选中项 = 关掉检视器。产物聚合列表已移除，检视器之上就是总览，
      // 所以这里直接回 hub，而不是留在 inspector 里渲染一份「空列表」。
      previewView: step ? 'inspector' : 'hub',
      ...(step ? { previewOpen: true } : {})
    }),

  // 收起面板时一并退出展开态：只剩 40px 轨道时没有「铺满」这回事，
  // 否则下次点开右栏会立刻铺满整个主区域。
  setPreviewOpen: (open) =>
    set(open ? { previewOpen: true } : { previewOpen: false, previewExpanded: false }),

  openPlan: () =>
    set({
      previewView: 'plan',
      previewOpen: true,
      // 计划与「正在看哪一步」是两件事，进来就把检视器清掉，避免返回时跳回旧步骤。
      inspectedStep: null
    }),

  openHub: () =>
    set({
      previewView: 'hub',
      previewOpen: true,
      inspectedStep: null
    }),

  openFilePreview: (file) =>
    set({
      previewFile: file,
      previewView: 'file',
      previewOpen: true,
      inspectedStep: null
    }),

  togglePreview: () =>
    set((state) =>
      state.previewOpen
        ? { previewOpen: false, previewExpanded: false }
        : { previewOpen: true }
    ),

  // 只切布局状态，不碰 previewWidth / localStorage。
  setPreviewExpanded: (expanded) => set({ previewExpanded: expanded }),

  setPreviewWidth: (width) => {
    if (width == null) {
      localStorage.removeItem(STORAGE_KEYS.PREVIEW_WIDTH)
    } else {
      localStorage.setItem(STORAGE_KEYS.PREVIEW_WIDTH, String(Math.round(width)))
    }
    set({ previewWidth: width })
  },

  setPreviewResizing: (resizing) => set({ previewResizing: resizing }),

  // openDiff —— 收起只折叠面板，视图态保留，再展开仍是同一份文件变更；
  // 切会话时由 clearInspectedStep 归位。
  openDiff: (summary, turnKey) =>
    set({
      previewView: 'diff',
      previewOpen: true,
      diffSummary: summary ?? null,
      diffTurnKey: turnKey ?? null
    }),

  // closeDiff —— 返回总览：变更与产物现在是平级的两域，从变更退出来回到它们共同的上一层，
  // 而不是掉进产物列表（用户下一次想看的未必是产物）。
  // 轮次标识一并清空：否则关掉再打开别的卡片时，上一轮的高亮可能还留着。
  closeDiff: () => set({ previewView: 'hub', diffTurnKey: null })
}))
