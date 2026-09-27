import { CODING_TOOLS } from '@/utils/constants'
import type { ToolDefinition, ToolExecutionResult } from '@shared/types'

// Note: `window.nova` is typed globally by src/preload/index.d.ts
// (interface NovaAPI). The preload exposes it via contextBridge when
// running inside Electron. In web mode it is undefined at runtime, so
// we use optional chaining (`window.nova?.isElectron`) to guard access.

// ---------------------------------------------------------------------------
// Built-in tool definitions
// ---------------------------------------------------------------------------

/**
 * The built-in coding tools available to the LLM (read_file, write_file,
 * edit_file, run_command, list_directory).
 */
export const BUILT_IN_TOOLS: ToolDefinition[] = CODING_TOOLS as ToolDefinition[]

/**
 * Returns the tool definitions appropriate for the given workspace mode.
 * Currently all modes expose the same coding toolset, but this function
 * allows future expansion (e.g. a "research" mode with web tools).
 */
export function getToolsForMode(mode?: string): ToolDefinition[] {
  switch (mode) {
    case 'coding':
    case 'code':
    case undefined:
      return BUILT_IN_TOOLS
    default:
      return BUILT_IN_TOOLS
  }
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

/**
 * Execute a tool call locally.
 *
 * - When running inside Electron (`window.nova.isElectron`), delegates to
 *   the preload bridge which calls the main process via IPC.
 * - In web mode (no Electron), returns a simulated response so the chat
 *   flow can still be demonstrated.
 *
 * `conversationId` 用于让主进程按会话解析沙箱根，避免多会话共用同一工作目录。
 */
export async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
  conversationId?: number
): Promise<ToolExecutionResult> {
  if (window.nova?.isElectron) {
    // LLM 可能用 path / dirPath / filePath 等不同 key 表达路径，统一兼容取第一个非空。
    const pathArg = (): string | undefined => {
      const v = args?.path ?? args?.dirPath ?? args?.filePath
      return typeof v === 'string' && v.trim() ? v : undefined
    }
    switch (toolName) {
      case 'read_file':
        return await window.nova.readFile(pathArg() ?? '', conversationId)
      case 'write_file':
        return await window.nova.writeFile(
          pathArg() ?? '',
          (args?.content as string) ?? '',
          conversationId
        )
      case 'edit_file':
        return await window.nova.editFile(
          pathArg() ?? '',
          (args?.oldText as string) ?? '',
          (args?.newText as string) ?? '',
          conversationId
        )
      case 'run_command':
        return await window.nova.runCommand(
          (args?.command as string) ?? '',
          args?.cwd as string | undefined,
          conversationId
        )
      case 'list_directory':
        return await window.nova.listDirectory(pathArg() ?? '', conversationId)
      default:
        return { success: false, error: `Unknown tool: ${toolName}` }
    }
  }

  // Fallback: simulate tool execution for web mode
  return {
    success: true,
    data: `[Simulated] ${toolName} executed with ${JSON.stringify(args)}`
  }
}
