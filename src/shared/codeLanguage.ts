/**
 * 文件路径 → 代码语言标识（主进程与渲染层共用）。
 *
 * <p>主进程拿它给附件标注围栏语言，渲染层拿它给 diff 选 highlight.js 语法。
 * 放在 shared 层是为了避免两边各写一份映射后悄悄分叉 —— 同一个 `.ts` 文件
 * 在附件预览和 diff 面板里必须是同一种语言。</p>
 */

/** 常见扩展名 → 代码围栏语言标识（未命中回退 text）。 */
export const EXT_LANGUAGE: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.java': 'java',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.kt': 'kotlin',
  '.swift': 'swift',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.md': 'markdown',
  '.html': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.sql': 'sql',
  '.sh': 'bash',
  '.bat': 'batch',
  '.ps1': 'powershell',
  '.xml': 'xml',
  '.txt': 'text',
  '.log': 'text',
  '.csv': 'text'
}

/** 按文件路径推断语言标识；不依赖 node:path，渲染层可直接调用。 */
export function languageForPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  const dot = normalized.lastIndexOf('.')
  if (dot <= slash) return 'text'
  return EXT_LANGUAGE[normalized.slice(dot).toLowerCase()] ?? 'text'
}
