// ==================== Auth Types ====================

export interface UserInfo {
  userId: number
  username: string
  userAccount: string
  email: string | null
  phone: string | null
  gender: string | null
  age: number | null
  refreshToken?: string | null
  accessToken?: string | null
}

export interface LoginRequest {
  account: string
  password: string
}

export interface RegisterRequest {
  username: string
  password: string
  email?: string
  phone?: string
  verifyCode: string
  verifyType: 'email' | 'phone'
  gender?: 'male' | 'female' | 'other'
  age?: number
}

export interface SendCodeRequest {
  target: string
  type: 'email' | 'phone'
}

export interface RefreshRequest {
  refreshToken: string
}

// ==================== User Types ====================

export interface UserProfile {
  id: number
  username: string
  userAccount: string
  email: string | null
  phone: string | null
  gender: string | null
  age: number | null
  createTime: string
}

export interface UpdateProfileRequest {
  email?: string
  phone?: string
  gender?: 'male' | 'female' | 'other'
  age?: number
}

// ==================== Conversation Types ====================

export interface Conversation {
  id: number
  userId: number
  model: string
  title: string
  promptTemplateCode: string | null
  /** 所属项目文件夹，null=全局/未指定 */
  projectPath: string | null
  createTime: string
}

export interface CreateConversationRequest {
  title?: string
  model?: string
  promptTemplateCode?: string
  projectPath?: string
}

export interface Message {
  id: number
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
  /** 思考/推理内容，assistant 独有，单独存档，不出现在正文 */
  reasoning?: string
  /** 工具调用 JSON 串（数组），assistant 独有，用于渲染工具步骤 */
  toolCalls?: string
  /** 工具结果消息关联的工具调用 ID，用于把结果挂到对应的命令卡片上 */
  toolCallId?: string
  status: 'complete' | 'interrupted'
  createTime: string
}

export interface ConversationDetail {
  id: number
  userId: number
  model: string
  title: string
  promptTemplateCode: string | null
  projectPath: string | null
  createTime: string
  messages: Message[]
  pageNum: number
  pageSize: number
  totalElements: number
  hasOlder: boolean
  hasNewer: boolean
}

// ==================== SSE Event Types ====================

export type SSEEventType =
  | 'content'
  | 'reasoning'
  | 'tool_calls'
  | 'agent_request_approval'
  | 'done'
  | 'error'
  | 'multi_agent_plan'
  | 'agent_role_start'
  | 'agent_message'
  | 'multi_agent_done'
  | 'approval_required'
  | 'tool_call'
  | 'tool_result'
  // 子代理执行事件（后端 scoped 协议）
  | 'agent_start'
  | 'agent_end'
  | 'agent_tool_result'
  | 'sub_agent_error'
  | 'agent_approval_expired'

export interface SSEEvent {
  type: SSEEventType
  content?: string
  toolCallId?: string
  toolName?: string
  arguments?: string | Record<string, unknown>
  message?: string
  summary?: string
  // Multi-agent fields
  plan?: string[]
  promptCode?: string
  personaName?: string
  personaAvatar?: string
  taskId?: number
  // 子代理作用域字段（agent_start/agent_end/agent_tool_result 及带 agentPath 的
  // content/reasoning/tool_calls 都会携带，前端据此重建嵌套层级）
  agentPath?: string
  agentId?: string
  agentName?: string
  agentAvatar?: string
  success?: boolean
}

// ==================== Message Stream Types ====================

export interface ActiveFile {
  path: string
  language: string
  content: string
}

export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: string
      properties: Record<string, unknown>
      required?: string[]
    }
  }
}

export interface SendMessageRequest {
  content?: string
  toolCallId?: string
  tools?: ToolDefinition[]
  toolChoice?: string
  projectPath?: string
  mode?: string
  model?: string
  /** AI 沙箱权限级别：readonly / standard / full（完全访问）。full 时敏感工具自动放行。 */
  sandboxLevel?: string
  toolResults?: Array<{
    name: string
    content: string
    toolCallId: string
  }>
  activeFiles?: ActiveFile[]
}

export interface ToolResultRequest {
  toolCallId: string
  success: boolean
  data?: unknown
  durationMs?: number
  error?: {
    code?: string
    message?: string
    recoverable?: boolean
  }
}

export interface ApprovalRequest {
  toolCallId: string
  approved: boolean
  data?: string
}

// ==================== Checkpoint Types ====================

export type CheckpointType =
  | 'user_message'
  | 'assistant_message'
  | 'tool_complete'
  | 'BACKTRACK_FORK'

export interface Checkpoint {
  id: number
  checkpointType: CheckpointType
  messageId: number | null
  stepIndex: number | null
  label: string
  createdAt: string
}

export interface BacktrackRequest {
  checkpointId: number
  tools?: ToolDefinition[]
  mode?: string
  sandboxLevel?: string
}

export interface BacktrackResponse {
  checkpointId: number
  /** 回溯点用户消息文字，用于回填输入框 */
  message: string
  messageId: number | null
}

// ==================== File Change Tracking Types ====================

/** 单个文件的变更（oldContent=修改前全文，newContent=修改后全文；新增文件 oldContent 为空） */
export interface FileChangeInfo {
  /** 相对项目根的路径，如 src/App.tsx */
  path: string
  /** 绝对路径 */
  absPath: string
  /** 修改前全文（新文件为 null） */
  oldContent: string | null
  /** 修改后全文 */
  newContent: string
  /** 新增行数 */
  additions: number
  /** 删除行数 */
  deletions: number
}

/** 一次任务（agent run）结束后返回的文件变更汇总 */
export interface FileChangeSummary {
  conversationId: number
  files: FileChangeInfo[]
  totalFiles: number
  totalAdditions: number
  totalDeletions: number
}

// ==================== Model Types ====================

export interface ModelInfo {
  id: string
  name: string
  provider: string
}

export interface ModelsResponse {
  models: ModelInfo[]
  default: string
}

// ==================== Prompt Template Types ====================

export interface PromptTemplate {
  id: number
  code: string
  name: string
  category: string
  content: string
  description: string | null
  isDefault: boolean
  isActive: boolean
  version: number
  createTime: string
  updateTime: string
}

// ==================== Agent / System Types ====================

export interface AgentInfo {
  code: string
  name: string
  avatar: string
  description: string
}

export interface AgentSystem {
  code: string
  name: string
  description: string
  sortOrder: number
  agents: AgentInfo[]
}

export interface MultiAgentTaskRequest {
  conversationId?: number
  task: string
  mode?: string
  strategy: 'route' | 'collaborate'
  promptCodes?: string[]
  toolDefs?: ToolDefinition[]
}

// ==================== Error Types ====================

export interface ApiError {
  timestamp: string
  status: number
  error: string
  message: string
  path: string
}

// ==================== Electron IPC Types ====================

export interface ToolExecutionContext {
  toolName: string
  arguments: Record<string, unknown>
  projectPath?: string
}

export interface ToolExecutionResult {
  success: boolean
  data?: string
  error?: string
  durationMs?: number
}

// ==================== Streaming Message State ====================

export interface StreamingMessage {
  role: 'assistant'
  content: string
  reasoning: string
  toolCalls: SSEEvent[]
  status: 'streaming' | 'complete' | 'error' | 'awaiting_tool' | 'awaiting_approval'
  summary?: string
}

// ==================== UI State Types ====================

export type ViewMode = 'chat' | 'settings'

export interface Toast {
  id: string
  type: 'success' | 'error' | 'info' | 'warning'
  message: string
}
