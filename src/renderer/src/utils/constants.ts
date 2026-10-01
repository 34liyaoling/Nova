// API Configuration
// 认证走 Bearer token（Authorization 头），无需 cookie/同源，生产直连云端。
// Development 由 Vite 代理 /api → VITE_BACKEND_URL 指向的后端。
// Production 直接用 VITE_BACKEND_URL（构建期注入），留空则回退默认 https 云端地址。
// 生产默认走 HTTPS，避免明文 http 回退；如需自定义后端，在 .env.production 里设
// VITE_BACKEND_URL=https://<域名或IP>:<端口> 并重新打包即可。
const DEFAULT_BACKEND = 'https://www.thenova.fun'
const BACKEND_HOST = (import.meta.env.VITE_BACKEND_URL as string | undefined) || DEFAULT_BACKEND
export const API_BASE_URL = import.meta.env.DEV ? '/api' : `${BACKEND_HOST.replace(/\/$/, '')}/api`

// 网页登录（Web Login）开关。
// 链路已就绪（桌面端本地回环回调 + 后端 /api/auth/weblogin/authorize|exchange），
// 但官网登录页尚未上线，打开会跳到 404，所以默认关闭。官网就绪后改为 true，
// AuthDialog 就会出现「使用网页登录」入口，原有表单保留作兜底。
export const WEB_LOGIN_ENABLED = false

// LocalStorage keys
export const STORAGE_KEYS = {
  ACCESS_TOKEN: 'nova_access_token',
  REFRESH_TOKEN: 'nova_refresh_token',
  THEME: 'nova_theme',
  SELECTED_MODEL: 'nova_selected_model',
  SELECTED_WORKSPACE: 'nova_selected_workspace',
  PROJECT_PATH: 'nova_project_path',
  SANDBOX_LEVEL: 'nova_sandbox_level',
  BACKEND_URL: 'nova_backend_url'
} as const

// Default values
export const DEFAULTS = {
  PAGE_SIZE: 20,
  MODEL: 'deepseek',
  THEME: 'light' as const
} as const

// Built-in tool definitions for the coding workspace
export const CODING_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description: '读取指定路径的文件内容',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件的绝对路径'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'write_file',
      description: '将内容写入指定路径的文件（覆盖已有内容）',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件的绝对路径'
          },
          content: {
            type: 'string',
            description: '要写入的文件内容'
          }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'edit_file',
      description: '编辑指定文件：替换文件中的某段文本',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件的绝对路径'
          },
          oldText: {
            type: 'string',
            description: '要替换的原文本'
          },
          newText: {
            type: 'string',
            description: '替换后的新文本'
          }
        },
        required: ['path', 'oldText', 'newText']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'run_command',
      description: '在系统终端中执行命令',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: '要执行的命令'
          },
          cwd: {
            type: 'string',
            description: '工作目录（可选）'
          }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_directory',
      description: '列出指定目录下的文件和文件夹',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '目录的绝对路径'
          }
        },
        required: ['path']
      }
    }
  }
]

// Tools that require user approval
export const DANGEROUS_TOOLS = ['delete_file', 'run_command', 'write_file', 'edit_file']

// Password validation
export const PASSWORD_RULES = {
  minLength: 8,
  maxLength: 100,
  pattern: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&#^()_\-+=\[\]{}|;:'",.<>?/`~])[A-Za-z\d@$!%*?&#^()_\-+=\[\]{}|;:'",.<>?/`~]+$/
}

// Routes
export const ROUTES = {
  LOGIN: '/login',
  REGISTER: '/register',
  CHAT: '/chat',
  SETTINGS: '/settings'
} as const
