/**
 * 工作区与项目选择 —— dialog 选择框、`sandbox:set-project`、会话工作目录分配。
 *
 * <p>从 `ipc/fileHandlers.ts` 抽出。这一组 handler 是**唯一**能改写执行根的地方：
 * 手选目录（全局根）与会话自动目录（按会话根）在这里分流，两者刻意不混用 ——
 * 以前共用一个 projectRoot，导致第二个会话直接复用第一个会话的工作目录。</p>
 */
import { BrowserWindow, dialog } from 'electron'
import { mkdir, open, readFile, stat } from 'fs/promises'
import { join } from 'path'
import type { AttachmentFile, SelectFilesResult } from '../../shared/types'
import type { SandboxPermission } from '../sandbox/policy'
import {
  clearSessionDecisions,
  getApprovalPolicy,
  getFileAccess,
  getLegacyPermission,
  revokeAllGrants,
  setLegacyPermission,
  splitLegacyPermission
} from '../sandbox/policy'
import { confirmElevation, wideningDetail } from '../sandbox/authorize'
import { grantScopeOf, validateUserRoot } from '../sandbox/scopeCheck'
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_FILES, decodeOutput } from '../tools/common'
import { languageForPath } from '../../shared/codeLanguage'
import {
  bumpProjectGeneration,
  defaultWorkspaceRoot,
  getSessionRoot,
  getUserSelectedRoot,
  isStaleProjectGeneration,
  resolveRootForConversation,
  setSessionRoot,
  setUserSelectedRoot
} from './scope'

/**
 * 旧版三档（readonly/standard/full）入口：设置页与 preload 仍在调用，
 * 内部会翻译成两维模型（fileAccess + approvalPolicy）。
 */
// ---------------------------------------------------------------------------
// Handler: dialog:select-folder / sandbox state
// ---------------------------------------------------------------------------

/**
 * 只负责弹出目录选择框并返回所选路径。沙箱根的设置与校验统一走
 * `sandbox:set-project`，避免两条路径各自维护状态。
 */
export async function handleSelectFolder(
  event: Electron.IpcMainInvokeEvent
): Promise<{ canceled: boolean; path?: string }> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const opts: Electron.OpenDialogOptions = {
    title: '选择项目文件夹',
    properties: ['openDirectory']
  }
  const result = win
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts)
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true }
  }
  return { canceled: false, path: result.filePaths[0] }
}

/**
 * 读取单个附件：按字节上限读前缀，做二进制探测，再按 UTF-8→GBK 解码。
 * 不走沙箱校验——文件由用户在系统对话框里显式点选，属用户主动授权。
 */
export async function readAttachment(
  absPath: string
): Promise<{ content: string; truncated: boolean; language: string; size: number }> {
  const st = await stat(absPath)
  if (!st.isFile()) throw new Error('不是普通文件')

  const readLen = Math.min(st.size, MAX_ATTACHMENT_BYTES)
  const fh = await open(absPath, 'r')
  let buf: Buffer
  try {
    buf = Buffer.alloc(readLen)
    await fh.read(buf, 0, readLen, 0)
  } finally {
    await fh.close()
  }
  if (buf.includes(0)) throw new Error('二进制文件，暂不支持')

  const truncated = st.size > MAX_ATTACHMENT_BYTES
  return {
    content: decodeOutput(buf, truncated),
    truncated,
    language: languageForPath(absPath),
    size: st.size
  }
}

/**
 * 弹出系统选文件框（可多选），读取选中文件内容返回给渲染层。
 * 仅文本类文件可附加；二进制、超数量、读取失败的文件进入 skipped 明细，不中断其余文件。
 */
export async function handleSelectFiles(
  event: Electron.IpcMainInvokeEvent
): Promise<SelectFilesResult> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const opts: Electron.OpenDialogOptions = {
    title: '选择要附加的文件',
    properties: ['openFile', 'multiSelections']
  }
  const result = win
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts)
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, files: [], skipped: [] }
  }

  const files: AttachmentFile[] = []
  const skipped: { name: string; reason: string }[] = []
  const nameOf = (p: string): string => p.split(/[\\/]/).pop() ?? p

  for (const p of result.filePaths.slice(0, MAX_ATTACHMENT_FILES)) {
    try {
      const { content, truncated, language, size } = await readAttachment(p)
      files.push({ name: nameOf(p), path: p, language, content, size, truncated })
    } catch (e) {
      skipped.push({ name: nameOf(p), reason: e instanceof Error ? e.message : '读取失败' })
    }
  }
  if (result.filePaths.length > MAX_ATTACHMENT_FILES) {
    for (const p of result.filePaths.slice(MAX_ATTACHMENT_FILES)) {
      skipped.push({ name: nameOf(p), reason: `一次最多附加 ${MAX_ATTACHMENT_FILES} 个文件` })
    }
  }
  return { canceled: false, files, skipped }
}

export async function handleSetProject(
  _event: Electron.IpcMainInvokeEvent,
  path: string | null
): Promise<{ ok: boolean; projectPath: string | null; error?: string }> {
  const generation = bumpProjectGeneration()
  // 此处只更新界面选择；后台会话已绑定的根不受影响。
  if (!path || !path.trim()) {
    setUserSelectedRoot(null)
    revokeAllGrants()
    clearSessionDecisions()
    return { ok: true, projectPath: null }
  }
  const res = await validateUserRoot(path)
  if (isStaleProjectGeneration(generation)) {
    return { ok: false, projectPath: getUserSelectedRoot(), error: '目录选择已更新' }
  }
  if ('error' in res) {
    // 非法根：保持当前根不变，把错误回给渲染层提示。
    return { ok: false, projectPath: getUserSelectedRoot(), error: res.error }
  }
  setUserSelectedRoot(res.root)
  // 换了工作目录：旧的越界授权不再适用，重新起算。
  revokeAllGrants()
  clearSessionDecisions()
  return { ok: true, projectPath: getUserSelectedRoot() }
}

export async function handleSetPermission(
  event: Electron.IpcMainInvokeEvent,
  level: SandboxPermission
): Promise<{ ok: boolean; permission: SandboxPermission }> {
  if (level !== 'readonly' && level !== 'standard' && level !== 'full') {
    return { ok: false, permission: getLegacyPermission() }
  }

  // 任何**放宽**都要原生确认，不只是 full。
  //
  // 旧实现只在升到 full 时确认，于是 `readonly → standard`（= 放开写文件）是一次
  // 静默的提权：渲染层被攻破后调一次 IPC 就能写盘，而 full 那条路反而有弹窗挡着。
  // 现在两维都检查：写权限放开、审批强度放开，各自都要过系统对话框。
  const split = splitLegacyPermission(level)
  const wideningAccess = split.fileAccess === 'write' && getFileAccess() === 'readonly'
  const wideningApproval =
    split.approvalPolicy === 'never' && getApprovalPolicy() !== 'never'
  if (wideningAccess || wideningApproval) {
    const ok = await confirmElevation(
      event,
      wideningDetail(wideningAccess, wideningApproval, split.approvalPolicy)
    )
    if (!ok) return { ok: false, permission: getLegacyPermission() }
  }

  const before = getLegacyPermission()
  // 三档在这里被映射到「文件访问 + 审批强度」两维；落盘与收紧时清空授权都在 policy 内部。
  setLegacyPermission(level)
  // 命令扫描的「已确认/已拒绝」记忆按档位复位：换了信任级别，旧结论不再适用。
  if (before !== getLegacyPermission()) clearSessionDecisions()
  return { ok: true, permission: getLegacyPermission() }
}

// ---------------------------------------------------------------------------
// Handler: sandbox:set-session-workspace
// 未选择项目文件夹时，为每个会话分配一个隔离的默认工作目录：
//   <userData>/work-mode-projects/<conversationId>
// 只登记并返回该会话的目录，不再改全局根（全局根会让所有会话串到同一个目录）。
// ---------------------------------------------------------------------------

export async function handleSetSessionWorkspace(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number,
  requestedRoot?: string | null
): Promise<{ ok: boolean; path: string | null; created: boolean; error?: string }> {
  try {
    if (!Number.isInteger(conversationId)) {
      return { ok: false, path: null, created: false, error: '无效的会话参数' }
    }
    // 仅回合开始时可显式重绑；界面选择变化不会改变已绑定的后台会话。
    if (requestedRoot !== undefined) {
      if (requestedRoot) {
        const checked = await validateUserRoot(requestedRoot)
        if ('error' in checked) throw new Error(checked.error)
        setSessionRoot(conversationId, checked.root)
      } else {
        setSessionRoot(conversationId, join(defaultWorkspaceRoot(), String(conversationId)))
      }
    }
    // 会话 id 为全局自增主键，天然唯一，直接作为目录名隔离各会话。
    const existing = getSessionRoot(conversationId)
    const dir = existing ?? getUserSelectedRoot() ?? join(defaultWorkspaceRoot(), String(conversationId))
    await mkdir(dir, { recursive: true })
    setSessionRoot(conversationId, dir)
    return { ok: true, path: dir, created: existing === undefined }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, path: null, created: false, error: `创建会话工作目录失败：${msg}` }
  }
}

// ---------------------------------------------------------------------------
// Handler: sandbox:get-auto-workspace
// 未手选文件夹的会话共用的「自动创建」目录根（<userData>/work-mode-projects）。
// 侧栏分组只需要展示 / 打开这个父目录；每个会话的实际执行根仍是其下按会话 ID
// 隔离的子目录 —— 不能把多个会话绑到同一个根，否则互相可写、快照回退会串。
// ---------------------------------------------------------------------------

export async function handleGetAutoWorkspace(): Promise<{
  ok: boolean
  path: string | null
  error?: string
}> {
  try {
    const dir = defaultWorkspaceRoot()
    await mkdir(dir, { recursive: true })
    return { ok: true, path: dir }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, path: null, error: `读取自动工作目录失败：${msg}` }
  }
}

