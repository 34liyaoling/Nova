/**
 * Parsed representation of a single tool call stored in an assistant
 * message's `toolCalls` JSON string.
 */
export interface ParsedToolCall {
  /** Tool-call id used to correlate this call with its `role: 'tool'` result. */
  id?: string
  name: string
  argumentsText?: string
}

/**
 * 会读写本地文件的工具名。「涉及文件」这类统计、产物归类都以它为准 ——
 * 会话头与右栏各维护一份的话，迟早会给出两个不一致的数字。
 */
export const FILE_PATH_TOOLS = new Set([
  'read_file',
  'write_file',
  'create_file',
  'edit_file',
])

/**
 * Parse the backend's `toolCalls` JSON string (an array of OpenAI-style tool
 * call objects) into a list of renderable tool calls.  Falls back to an empty
 * list when the string is not valid JSON.
 */
export function parseToolCalls(raw: string): ParsedToolCall[] {
  try {
    const data = JSON.parse(raw)
    const list = Array.isArray(data) ? data : [data]
    return list.map((tc) => {
      const fn = tc?.function
      const args =
        typeof fn?.arguments === 'string'
          ? fn.arguments
          : fn?.arguments != null
            ? JSON.stringify(fn.arguments)
            : tc?.arguments != null
              ? typeof tc.arguments === 'string'
                ? tc.arguments
                : JSON.stringify(tc.arguments)
              : undefined
      return {
        id: typeof tc?.id === 'string' ? tc.id : undefined,
        name:
          typeof fn?.name === 'string'
            ? fn.name
            : (tc?.toolName ?? tc?.name ?? 'tool'),
        argumentsText: args ?? undefined,
      }
    })
  } catch {
    return []
  }
}
