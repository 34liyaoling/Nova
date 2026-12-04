/**
 * 文件系统与命令 IPC 的**装配点**。
 *
 * <p>这个文件原来是 4776 行、46 个通道、五个互不相关的域（文件工具 / 命令执行 /
 * 沙箱审批 / 变更追踪 / 运行时管理）挤在一起。现在按域拆开，各自持有自己的状态：</p>
 *
 * <ul>
 *   <li>`workspace/scope.ts` —— 会话执行根的唯一归属（手选根 + 按会话根）</li>
 *   <li>`sandbox/scan.ts` —— 命令串拆词与越界目标提取（纯函数）</li>
 *   <li>`sandbox/scopeCheck.ts` —— 路径范围判定（纯逻辑，不含权限决策）</li>
 *   <li>`sandbox/authorize.ts` —— 授权决策与确认交互（唯一放行入口）</li>
 *   <li>`tracking/fileChanges.ts` —— 变更记账与读取</li>
 *   <li>`tools/common.ts` —— 结果包装、参数校验、输出解码与截断</li>
 *   <li>`tools/fileOps.ts` / `tools/command.ts` / `tools/approval.ts` —— 三组工具实现</li>
 *   <li>`shared/ipcChannels.ts` —— 频道名契约（主进程与 preload 共用一份）</li>
 *   <li>`ipc/runtimeHandlers.ts` / `ipc/sandboxHandlers.ts` —— 各自域的通达注册</li>
 * </ul>
 *
 * <p>本文件只保留三件事：**注册顺序**（哪个先、哪个后是有语义的）、
 * **跨域收尾挂钩**（轮末 git 对账、快照根解析）、以及对外的**重导出**。
 * 重导出是为了让既有调用方（`main/index.ts`、`mcp/McpManager.ts`、
 * `ipc/memoryHandlers.ts`、`ipc/skillHandlers.ts`）的 import 路径一个字都不用改。</p>
 */
import { registerSandboxConfirmIpc } from '../sandbox/confirm'
import { loadSandboxPolicy } from '../sandbox/policy'
import { registerApprovalHandlers } from '../tools/approval'
import { registerCommandHandlers } from '../tools/command'
import { registerFileToolHandlers } from '../tools/fileOps'
import { applyGitTurnChanges, registerTrackingHandlers } from '../tracking/fileChanges'
import { getSessionRoot, getUserSelectedRoot } from '../workspace/scope'
import {
  registerFileTurnSnapshotHandlers,
  setTurnCommitListener,
  setTurnRootResolver
} from './fileTurnSnapshots'
import { registerRuntimeHandlers } from './runtimeHandlers'
import { registerSandboxHandlers } from './sandboxHandlers'

// ── 对外门面：保持原有 import 路径可用 ──────────────────────────────────────
export { IPC_CHANNELS } from '../../shared/ipcChannels'
export {
  authorize,
  authorizeReadPathForConversation,
  classifyPathForConversation,
  type PathClassification,
  type ReadPathAuthorization,
  type ScopeCheck
} from '../sandbox/authorize'
export {
  killAllRunningCommands,
  killRunningCommandsForConversation,
  type CommandTaskStatus
} from '../tools/command'
export { clampCommandTimeout, clampTaskWait } from '../tools/limits'
export {
  setMcpActionDescriber,
  setMcpTrustSyncer,
  type McpActionDescriber
} from '../tools/approval'
export { findRulePathsInCommand } from '../sandbox/ruleScan'
export { flushAllFileChanges } from '../tracking/fileChanges'
export { resolveProjectRootForConversation, sandboxBaseDir } from '../workspace/scope'

/**
 * Register all file-system and command IPC handlers on ipcMain.
 * Must be called during app.whenReady(), before the BrowserWindow is created.
 *
 * <p>顺序有语义，别随手调换：</p>
 * <ol>
 *   <li>先注册各域通道 —— 渲染层一旦能调，就必须有对应实现；</li>
 *   <li>`registerSandboxConfirmIpc` 必须早于 `loadSandboxPolicy` —— 策略加载会读
 *       授权清单，此时若确认通道还没挂上，首次越界的确认会无处回传；</li>
 *   <li>快照相关最后挂钩 —— 它依赖前面注册好的根解析与追踪状态。</li>
 * </ol>
 */
export function registerFileHandlers(): void {
  // 文件类工具（read / write / edit / list / search）
  registerFileToolHandlers()
  // 命令执行 + 后台任务（同时会清理上次进程遗留的超期任务日志）
  registerCommandHandlers()
  // 审批画像与登记
  registerApprovalHandlers()
  // 变更追踪（按轮记账 / 读账）
  registerTrackingHandlers()
  // 运行时（Python）探测与安装
  registerRuntimeHandlers()
  // 沙箱与工作区设置（权限中心 / 两维模式 / 规则 / 目录选择）
  registerSandboxHandlers()

  // 渲染层回传确认结果（app 内确认框）
  registerSandboxConfirmIpc()
  // 启动自恢复档位/超时/授权（在窗口创建前，渲染层首次查询即得权威值）
  loadSandboxPolicy()

  // 按轮的文件快照 IPC（只在本机读写，不上传）
  registerFileTurnSnapshotHandlers()
  // 轮末把「git 看得见、追踪看不见」的改动（命令行 / MCP / 删除）补进本轮记录
  setTurnCommitListener(applyGitTurnChanges)
  // 快照的根以主进程为准：命令跑在哪个目录只有主进程知道（渲染层未手选项目时只有会话根），
  // 根为空会让快照被静默跳过，命令行改动就永远进不了卡片。
  setTurnRootResolver((conversationId) => getSessionRoot(conversationId) ?? getUserSelectedRoot())
}
