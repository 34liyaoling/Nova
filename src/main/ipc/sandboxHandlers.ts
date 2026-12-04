/**
 * 沙箱与工作区设置通道 —— 权限中心、两维模式、自动批准规则、目录与会话根绑定。
 *
 * <p>从 `ipc/fileHandlers.ts` 的 `registerFileHandlers` 里整段摘出：这一组通道都会
 * **放宽或收紧权限**，与「文件工具执行」的安全语义不同，混在同一个注册函数里
 * 容易让人以为它们共享同一套校验。</p>
 */
import { BrowserWindow, ipcMain } from 'electron'
import { RULE_IMMUNE_TOOLS, isSafeCommandVerb } from '../../shared/types'
import { confirmElevation, wideningDetail } from '../sandbox/authorize'
import {
  MAX_RULE_TOOL_LEN,
  clearRules,
  clearSessionDecisions,
  getApprovalPolicy,
  getConfirmTimeoutSec,
  getFileAccess,
  getLegacyPermission,
  getStatus as getPolicyStatus,
  listDecisions,
  listGrants,
  listRules,
  removeDecision,
  removeRule,
  revokeAllGrants,
  revokeGrant,
  setConfirmTimeoutSec as setPolicyConfirmTimeout,
  setMode,
  upsertRule,
  type ApprovalPolicy,
  type ApprovalRule,
  type FileAccess,
  type SandboxOpKind
} from '../sandbox/policy'
import {
  handleGetAutoWorkspace,
  handleSelectFiles,
  handleSelectFolder,
  handleSetPermission,
  handleSetProject,
  handleSetSessionWorkspace
} from '../workspace/handlers'
import { IPC_CHANNELS } from '../../shared/ipcChannels'

export function registerSandboxHandlers(): void {
  // 「我的授权」：一份平铺的决策表 + 统一撤销。返回撤销后的快照，省掉一次往返。
  // 信任名单与决策表一起返回：面板要在一处说清"哪些免问、凭什么免问"。
  ipcMain.handle(IPC_CHANNELS.LIST_DECISIONS, () => ({
    decisions: listDecisions(),
    trustedMcpServers: getPolicyStatus().trustedMcpServers
  }))
  ipcMain.handle(IPC_CHANNELS.REMOVE_DECISION, (_event, id: string) => ({
    ok: removeDecision(id),
    decisions: listDecisions(),
    trustedMcpServers: getPolicyStatus().trustedMcpServers
  }))

  ipcMain.handle(IPC_CHANNELS.SELECT_FOLDER, handleSelectFolder)
  ipcMain.handle(IPC_CHANNELS.SELECT_FILES, handleSelectFiles)
  ipcMain.handle(IPC_CHANNELS.SET_PROJECT, handleSetProject)
  ipcMain.handle(IPC_CHANNELS.SET_PERMISSION, handleSetPermission)

  // 查询当前档位（权威值）：启动时渲染层用它对齐 UI，避免把已确认过的 full
  // 档位再推一遍、重复弹原生确认框。
  ipcMain.handle(IPC_CHANNELS.GET_PERMISSION, () => ({
    permission: getLegacyPermission()
  }))

  // 沙箱设置：确认框等待时长。旧通道保留（输入框等仍在用），实现已切到 policy。
  ipcMain.handle(IPC_CHANNELS.GET_SANDBOX_SETTINGS, () => {
    const s = getPolicyStatus()
    return {
      confirmTimeoutSec: s.confirmTimeoutSec,
      minConfirmTimeoutSec: s.minConfirmTimeoutSec,
      maxConfirmTimeoutSec: s.maxConfirmTimeoutSec
    }
  })
  ipcMain.handle(
    IPC_CHANNELS.SET_SANDBOX_SETTINGS,
    (_event, patch: unknown): { confirmTimeoutSec: number } => {
      let next = getConfirmTimeoutSec()
      if (typeof patch === 'object' && patch !== null) {
        const p = patch as { confirmTimeoutSec?: unknown }
        if (p.confirmTimeoutSec !== undefined) {
          next = setPolicyConfirmTimeout(p.confirmTimeoutSec)
        }
      }
      return { confirmTimeoutSec: next }
    }
  )

  // ── 权限中心 ────────────────────────────────────────────────────────────
  // 一次拿全：设置页不该发三个 IPC 再自己拼，那样必然出现「档位已变、授权清单还是旧的」。
  // 注意这里**不含后端审批超时**：那个值来自服务端配置，前端走 /api/agent/policy 拿。
  ipcMain.handle(IPC_CHANNELS.GET_SANDBOX_STATUS, () => getPolicyStatus())

  ipcMain.handle(
    IPC_CHANNELS.REVOKE_GRANT,
    (_event, root: unknown, kinds: unknown): { grants: ReturnType<typeof listGrants> } => {
      if (typeof root !== 'string' || !root.trim()) return { grants: listGrants() }
      const clean = Array.isArray(kinds)
        ? kinds.filter(
            (k): k is SandboxOpKind => k === 'read' || k === 'write' || k === 'command'
          )
        : undefined
      return { grants: revokeGrant(root, clean) }
    }
  )

  ipcMain.handle(IPC_CHANNELS.REVOKE_ALL_GRANTS, () => ({ grants: revokeAllGrants() }))

  // ── 两维模型与自动批准规则 ──────────────────────────────────────────────
  // 这两组通道都可能「放宽」权限，因此各自过 confirmElevation（原生确认）。
  ipcMain.handle(IPC_CHANNELS.SET_SANDBOX_MODE, async (event, patch: unknown) => {
    const p = (typeof patch === 'object' && patch !== null ? patch : {}) as {
      fileAccess?: unknown
      approvalPolicy?: unknown
    }
    const next: { fileAccess?: FileAccess; approvalPolicy?: ApprovalPolicy } = {}
    if (p.fileAccess === 'readonly' || p.fileAccess === 'write') next.fileAccess = p.fileAccess
    if (
      p.approvalPolicy === 'strict' ||
      p.approvalPolicy === 'danger-only' ||
      p.approvalPolicy === 'never'
    ) {
      next.approvalPolicy = p.approvalPolicy
    }
    if (next.fileAccess === undefined && next.approvalPolicy === undefined) {
      return { ok: false, status: getPolicyStatus() }
    }

    const wideningAccess = next.fileAccess === 'write' && getFileAccess() === 'readonly'
    const wideningApproval =
      next.approvalPolicy === 'never' && getApprovalPolicy() !== 'never'
    if (wideningAccess || wideningApproval) {
      const ok = await confirmElevation(
        event,
        wideningDetail(
          wideningAccess,
          wideningApproval,
          next.approvalPolicy ?? getApprovalPolicy()
        )
      )
      if (!ok) return { ok: false, status: getPolicyStatus() }
    }

    const before = getLegacyPermission()
    const status = setMode(next)
    if (before !== status.permission) clearSessionDecisions()
    return { ok: true, status }
  })

  ipcMain.handle(
    IPC_CHANNELS.UPSERT_RULE,
    async (
      event,
      rule: unknown
    ): Promise<{ ok: boolean; rules: ApprovalRule[]; reason?: 'rejected' | 'cancelled' }> => {
      const r = (typeof rule === 'object' && rule !== null ? rule : {}) as {
        tool?: unknown
        action?: unknown
        commandPrefix?: unknown
      }
      if (typeof r.tool !== 'string' || !r.tool.trim()) {
        return { ok: false, reason: 'rejected', rules: listRules() }
      }
      if (r.action !== 'allow' && r.action !== 'deny') {
        return { ok: false, reason: 'rejected', rules: listRules() }
      }
      const tool = r.tool.trim()
      // 与 policy / 后端的限制保持一致，在**弹确认框之前**就拒掉：
      // 让用户先点一次系统确认、再告诉他「这条规则不生效」是最差的顺序。
      if (tool.length > MAX_RULE_TOOL_LEN) {
        return { ok: false, reason: 'rejected', rules: listRules() }
      }

      // 命令前缀：run_command 的"不再审核"必须收窄到首词。
      // 非法/破坏性首词在这里就拒（避免先弹系统确认再说不生效）；
      // 合法前缀会让下面的免疫检查放行——它只放开一个首词，不是工具级放开。
      const rawPrefix = typeof r.commandPrefix === 'string' ? r.commandPrefix.trim() : ''
      const commandPrefix =
        rawPrefix && isSafeCommandVerb(rawPrefix) ? rawPrefix : undefined
      if (
        r.action === 'allow' &&
        !commandPrefix &&
        (tool === '*' || RULE_IMMUNE_TOOLS.includes(tool))
      ) {
        return { ok: false, reason: 'rejected', rules: listRules() }
      }

      // allow 会跳过审批，必须过原生确认；deny 是收紧，直接落。
      if (r.action === 'allow') {
        const scope = commandPrefix ? `（仅 ${commandPrefix} 开头的命令）` : ''
        const ok = await confirmElevation(
          event,
          `· 以后调用 ${tool} ${scope}时不再逐次请求审批\n\n` +
            `这条规则只减少打扰，不会扩大 AI 能访问的路径范围。`
        )
        if (!ok) return { ok: false, reason: 'cancelled', rules: listRules() }
      }
      return {
        ok: true,
        rules: upsertRule({
          tool,
          action: r.action,
          ...(commandPrefix ? { commandPrefix } : {})
        })
      }
    }
  )

  ipcMain.handle(IPC_CHANNELS.REMOVE_RULE, (_event, tool: unknown, commandPrefix: unknown) => {
    if (typeof tool !== 'string') return { rules: listRules() }
    // 前缀规则的删除必须带上前缀：同一工具可以有多条（dir 与 git 并存）
    const prefix = typeof commandPrefix === 'string' ? commandPrefix : undefined
    return { rules: removeRule(tool, prefix) }
  })

  ipcMain.handle(IPC_CHANNELS.CLEAR_RULES, () => ({ rules: clearRules() }))
  ipcMain.handle(IPC_CHANNELS.SET_SESSION_WORKSPACE, handleSetSessionWorkspace)
  ipcMain.handle(IPC_CHANNELS.GET_AUTO_WORKSPACE, handleGetAutoWorkspace)

}
