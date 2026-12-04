/**
 * 沙箱权限 —— 两维模型（文件访问 × 审批强度）、授权、规则、动作画像。
 *
 * <p>从 `shared/types.ts` 按域切出。这一块决定「AI 能不能动这台机器」，
 * 类型必须与主进程 `sandbox/policy.ts` 的落盘结构逐字对应，改任一侧都要同步。</p>
 */

import type { ActiveFile, ImagePayload, ToolDefinition } from './chat'
import type { AgentDefinition, MemoryOptions, SkillMeta } from './plugin'

// ==================== 沙箱权限（两维模型） ====================

/**
 * 文件访问：**本地**边界，决定 `authorize` 是否允许写/命令。
 * 与后端审批强度互不影响——这是把旧三档拆开的原因。
 */
export type SandboxFileAccess = 'readonly' | 'write'

/**
 * 审批强度：**后端**行为，决定工具调用是否要人工确认。
 * - strict：写文件也要确认（最啰嗦，适合第一次用）
 * - danger-only：只有删除/命令/MCP 要确认
 * - never：完全访问 —— 后端不审批，客户端也不再确认越界访问与「命令无法校验」。
 *   仅「安全规则里被设为拒绝的位置」和只读档的写限制仍然生效。
 */
export type SandboxApprovalPolicy = 'strict' | 'danger-only' | 'never'

/** 旧的三档，仅用于兼容旧后端与旧 IPC。 */
export type SandboxPermission = 'readonly' | 'standard' | 'full'

/** 一次越界授权覆盖的操作类型。 */
export type SandboxOpKind = 'read' | 'write' | 'command'

export interface SandboxGrant {
  /** 授权时的原始路径（展示用）。 */
  root: string
  /** 该路径下已放行的操作类型。 */
  kinds: SandboxOpKind[]
  /** 授权时间（ISO）。 */
  grantedAt: string
}

/** 自动批准规则：只减少打扰，不扩大可访问范围。 */
export interface SandboxRule {
  /** 工具名，支持尾部 `*` 通配（如 `mcp__github__*`）。 */
  tool: string
  action: 'allow' | 'deny'
  /**
   * 仅 `run_command` 使用：命令**首词**（如 `dir`、`git`）。
   *
   * <p>整个工具级的 allow 对命令等于全面放开，所以命令的"不再审核"必须收窄到前缀。
   * 只允许安全字符（字母数字点横线），且破坏性首词（del / format 等）在入口就被拒绝。</p>
   */
  commandPrefix?: string
}

/** 权限中心的聚合快照（设置页一次拉全）。 */
export interface SandboxStatus {
  fileAccess: SandboxFileAccess
  approvalPolicy: SandboxApprovalPolicy
  /** 由两维派生的旧三档。 */
  permission: SandboxPermission
  confirmTimeoutSec: number
  minConfirmTimeoutSec: number
  maxConfirmTimeoutSec: number
  grants: SandboxGrant[]
  rules: SandboxRule[]
  /** 已信任的 MCP server：只有它们自报的只读注解会被采信。 */
  trustedMcpServers: string[]
}

/** 主进程 → 渲染层的 app 内确认请求。 */
export interface SandboxConfirmRequest {
  id: string
  reason: 'escape' | 'uncertain'
  targets: Array<{ kind: SandboxOpKind; target: string }>
  grantKinds: SandboxOpKind[]
  timeoutMs: number
  note?: string
  /** 当前会话的工作目录：用户判断"这算不算越界"的基准线。 */
  workspace?: string
}

/**
 * 路径目标的判定结论来源。
 * - out-of-scope：确知落在沙箱根外（硬性越界）
 * - dynamic：含 shell 展开（`%VAR%` / `$env:X`），落点静态不可知
 * - uncertain-script：内联脚本里的绝对路径，可能是真实访问也可能是字符串字面量
 */
export type ActionTargetReason = 'out-of-scope' | 'dynamic' | 'uncertain-script'

export interface ActionTarget {
  path: string
  reason: ActionTargetReason
}

/** 动作类型：本地命令 / 本地文件操作 / MCP 工具调用。 */
export type ActionKind = 'command' | 'file' | 'mcp'

/**
 * 这次动作会不会改变环境。
 * - read：只读，不改变任何东西
 * - additive：会写，但只新增（不覆盖、不删除）
 * - destructive：会覆盖 / 删除 / 外发，撤不回来
 * - unknown：**没有任何证据**（不是"确定危险"，是"不知道"）
 *
 * <p>`unknown` 和 `destructive` 在准入上等价（都问），在呈现上不等价：
 * 前者不能顶着"不可逆"的徽章去吓人，只能说"这个工具没声明自己的行为"。</p>
 */
export type ActionEffect = 'read' | 'additive' | 'destructive' | 'unknown'

/**
 * 结论的证据来源 —— 卡面上必须标出来，因为可信度完全不同。
 * - annotation：MCP server 自己的注解（只在已信任的 server 上采信）
 * - schema：参数声明 + 我们实测算出的路径
 * - heuristic：客户端按工具名推断（只用于升高风险）
 * - none：什么都没有
 */
export type ActionBasis = 'annotation' | 'schema' | 'heuristic' | 'none'

/** MCP 动作的额外事实（命令类动作为空）。 */
export interface McpActionFacts {
  server: string
  tool: string
  /** 用户是否已信任该 server：决定 server 自报的注解能不能采信。 */
  trusted: boolean
  /** 会与外部世界交互（开放世界）——风险不在文件系统上。 */
  external: boolean
  /** server 给的展示名（`annotations.title`），没有就用子工具名。 */
  title?: string
}

/**
 * 一次「动作」的风险画像。
 *
 * <p><b>为什么需要它</b>：审批判定原本只有工具名（`run_command`），而真正的风险是
 * 「命令做了什么 + 会碰到哪些路径 + 可不可逆」。三者分散在两个引擎里 —— 后端只看
 * 命令首词、主进程只看路径 —— 没有任何一处同时持有。画像把三者算成一个结论，
 * 让审批卡能显示「它会删掉 D 盘这两个目录」而不是「执行命令 run_command」。</p>
 *
 * <p><b>它不是安全边界</b>：只是一份呈现用的推导结果。真正的拦截仍在
 * `authorize`（路径）与 `assertCommandSafe`（破坏性命令）里。</p>
 */
export interface ActionProfile {
  kind: ActionKind
  tool: string
  /** 命令首词（去掉路径与 .exe），非命令工具为 null。 */
  verb: string | null
  /** 命令原文；MCP 动作为空串。 */
  command: string
  /** 解析后的实际工作目录（相对 cwd 已按沙箱根展开）。 */
  cwd: string
  targets: ActionTarget[]
  /** 删除 / 覆盖 / 外发这类不可逆动作（**只在有证据时**为 true）。 */
  irreversible: boolean
  /** 会不会改变环境；MCP 上取自注解或启发式。 */
  effect: ActionEffect
  /** 上面的结论从哪来。 */
  basis: ActionBasis
  mcp?: McpActionFacts
  /**
   * 绑定键：`sha256(tool + command + cwd)`。
   *
   * <p>用户在卡上批准的是**这一条**命令，执行时必须能证明跑的还是同一条 ——
   * 否则就成了「批 A 行 B」。执行侧用同一个键取回画像，取不到就退回原有确认流程。</p>
   */
  key: string
}

export interface DescribeActionRequest {
  tool: string
  /** run_command 的命令原文；MCP 工具为空。 */
  command: string
  /** run_command 的工作目录；MCP 工具忽略。 */
  cwd?: string
  /** 工具的完整入参（MCP 用它找路径类参数、判定子工具）。 */
  args?: Record<string, unknown>
  conversationId?: number
}

export type DescribeActionResult =
  | { ok: true; profile: ActionProfile }
  | { ok: false; error: string }

// ── 授权决策库（v5） ────────────────────────────────────────────────────────
// 定义放在共享层而不是 main/sandbox/decide.ts：设置页要按它渲染「我的授权」，
// 而渲染层不该 import 主进程模块。decide.ts 只是 type-only 转出这些名字。

/** 决策针对的稳定特征。 */
export type DecisionKind = 'tool' | 'command' | 'path' | 'target'

export type DecisionAction = 'allow' | 'deny'

/**
 * 记忆范围。
 * - persist：落盘，跨进程/跨会话有效（规则表、目录授权）
 * - session：仅本次运行有效（静态不可校验目标的确认/拒绝）
 */
export type DecisionScope = 'session' | 'persist'

/** 一次越界授权覆盖的操作类型。 */
export type DecisionOpKind = 'read' | 'write' | 'command'

/**
 * 一条授权决策。
 *
 * <p>四种 kind 的字段互斥（拆联合类型更"正确"，但序列化、清洗、迁移都要写四份分支，
 * 收益不抵成本）。{@link Decision.id} 是稳定身份，upsert 时按它去重。</p>
 */
export interface Decision {
  id: string
  kind: DecisionKind
  action: DecisionAction
  scope: DecisionScope
  createdAt: string
  /** kind=tool / command：工具名；tool 支持尾部 `*` 通配。 */
  tool?: string
  /** kind=command：命令首词（小写、不含路径与 .exe）。 */
  verb?: string
  /** kind=path：放行的目录。 */
  root?: string
  /** kind=path：该目录下已放行的操作类型。 */
  kinds?: DecisionOpKind[]
  /** kind=target：静态不可校验的原始 token（`%USERPROFILE%\x` 这类）。 */
  target?: string
  /** 一句人话，供「我的授权」面板展示。 */
  note?: string
}

/** 一次求值要问的问题：带哪些特征就判哪些维度，未带的维度视为不参与。 */
export interface DecisionQuery {
  tool?: string
  verb?: string
  path?: { root: string; kind: DecisionOpKind }
  target?: string
}

export interface SendMessageRequest {
  content?: string
  toolCallId?: string
  tools?: ToolDefinition[]
  projectPath?: string
  /**
   * 本地项目记忆（客户端读取 `<项目根>/.nova/memory/project.md` 后上行）。
   *
   * <p>服务端只在本轮注入为独立上下文段，不落库——项目记忆的事实源始终在用户机器上。
   * 无条目时客户端不带该字段。</p>
   */
  projectMemory?: string
  /**
   * 记忆开关（客户端本地偏好随请求上行）。
   *
   * <p>后端据此决定「注入哪些记忆段」与「下发哪些记忆工具」——两者必须同源，
   * 否则会出现「工具在、注入不在」：模型写了记忆，下一轮却看不到。</p>
   */
  memoryOptions?: MemoryOptions
  mode?: string
  model?: string
  /** 旧的三档字段：保留给尚未升级的后端（新后端会优先用下面两维）。 */
  sandboxLevel?: string
  /** 文件访问维度：由主进程派生后随请求上报，后端只用于展示/审计。 */
  fileAccess?: SandboxFileAccess
  /** 审批强度维度：后端据此决定工具调用是否需要人工审批。 */
  approvalPolicy?: SandboxApprovalPolicy
  /** 自动批准规则，deny 优先于 allow。 */
  approvalRules?: SandboxRule[]
  activeFiles?: ActiveFile[]
  /** 本轮随消息上行的图片（已压缩；base64 内联）。后端会按魔数复核格式。 */
  images?: ImagePayload[]
  /** 本次可用的技能元数据（客户端扫描本地技能目录后携带，已按启用状态与同名去重过滤）。 */
  skills?: SkillMeta[]
  /**
   * 本次可用的市场专家定义（客户端扫描本地已安装专家后携带）。
   *
   * <p>服务端只在本次请求内使用：暴露为 sub_agent__&lt;code&gt; 并在派发时作为系统提示词，
   * 请求结束即丢弃。不落库、不读客户端目录。</p>
   */
  agents?: AgentDefinition[]
  /** 用户显式 /name 调用时指定的技能名，可空。 */
  forcedSkill?: string
  /**
   * 本机环境事实块（客户端探测后上行）。
   *
   * <p>后端只把它追加到**最后一条 user 消息尾部**，不落库、不进 checkpoint、不参与记忆抽取。
   * 放尾部而不是 system：环境一变不会连累历史缓存（前缀缓存的失效边界是第一处字节差异）。</p>
   */
  clientEnv?: string
}
