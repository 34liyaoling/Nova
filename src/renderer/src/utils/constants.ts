// API Configuration
// 认证走 Bearer token（Authorization 头），无需 cookie/同源，生产直连云端。
// Development 由 Vite 代理 /api → VITE_BACKEND_URL 指向的后端。
// Production 直接用 VITE_BACKEND_URL（构建期注入），留空则回退共享默认域名。
// 生产默认走 HTTPS，避免明文 http 回退；如需自定义后端，在 .env.production 里设
// VITE_BACKEND_URL=https://<域名或IP>:<端口> 并重新打包即可。
import { DEFAULT_BACKEND_ORIGIN } from '@shared/backend'

const BACKEND_HOST = (import.meta.env.VITE_BACKEND_URL as string | undefined) || DEFAULT_BACKEND_ORIGIN
export const API_BASE_URL = import.meta.env.DEV ? '/api' : `${BACKEND_HOST.replace(/\/$/, '')}/api`

// 网页登录（Web Login）开关。
// 链路已就绪（桌面端本地回环回调 + 后端 /api/auth/weblogin/authorize|exchange），
// 但官网登录页尚未上线，打开会跳到 404，所以默认关闭。官网就绪后改为 true，
// 登录页（LoginPage）就会出现「使用网页登录」入口，原有表单保留作兜底。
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
  BACKEND_URL: 'nova_backend_url',
  DISABLED_SKILLS: 'nova_disabled_skills',
  // 左侧任务栏折叠态（本地偏好，纯界面记忆，不依赖后端）。
  SIDEBAR_COLLAPSED: 'nova_sidebar_collapsed',
  // 右栏用户自定义宽度（px）；缺失时走各视图的自适应默认档。
  PREVIEW_WIDTH: 'nova_preview_width'
} as const

// Default values
export const DEFAULTS = {
  PAGE_SIZE: 20,
  MODEL: 'deepseek',
  THEME: 'light' as const,
  /** 当前唯一的工作台系统 code，与后端 agent_system.code 对齐。 */
  SYSTEM_CODE: 'coding'
} as const

// 客户端工具定义：由前端持有唯一 schema（执行器即能力），无条件上送给后端。
// 后端只负责按系统白名单取名字交集，schema/描述一律以此处为准。
export const CLIENT_TOOLS = [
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
  },
  {
    type: 'function' as const,
    function: {
      name: 'run_skill',
      description:
        '加载一个可用技能的正文（L2），或该正文引用的附加文件（L3）。仅在任务与 system prompt 中列出的某个技能相关时才调用；先读取正文再按其中的步骤执行，不要臆测技能内容。',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '技能名，取自「可用技能」清单'
          },
          file: {
            type: 'string',
            description: '技能目录内的附加文件相对路径（可选；缺省读取该技能的 SKILL.md 正文）'
          }
        },
        required: ['name']
      }
    }
  }
]

/**
 * UI 上标为「高风险」的工具（审批卡红框 / 破坏色按钮）。
 *
 * <p><b>这不是审批口径</b>：哪个工具需要人工审批由后端按 `approvalPolicy` + 规则表
 * 判定（见 `UnifiedStreamService.toolRequiresApproval`）。`danger-only` 策略下
 * write_file / edit_file 其实**不**弹审批卡，但它们写盘仍有风险，所以在这里保留红色
 * 强调。别拿这张表当安全判断，它只决定视觉。</p>
 */
export const DANGEROUS_TOOLS = ['delete_file', 'run_command', 'write_file', 'edit_file']

// Routes
export const ROUTES = {
  LOGIN: '/login',
  REGISTER: '/register',
  CHAT: '/chat',
  SETTINGS: '/settings'
} as const
