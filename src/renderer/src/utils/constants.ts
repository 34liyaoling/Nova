// API Configuration
// 认证走 Bearer token（Authorization 头），无需 cookie/同源，生产直连云端。
// Development 由 Vite 代理 /api → VITE_BACKEND_URL 指向的后端。
// Production 直接用 VITE_BACKEND_URL（构建期注入），留空则回退共享默认域名。
// 生产默认走 HTTPS，避免明文 http 回退；如需自定义后端，在 .env.production 里设
// VITE_BACKEND_URL=https://<域名或IP>:<端口> 并重新打包即可。
import { DEFAULT_BACKEND_ORIGIN } from '@shared/backend'
import { DANGEROUS_TOOL_NAMES } from '@shared/toolContract'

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
  PREVIEW_WIDTH: 'nova_preview_width',
  // 记忆开关（用户级偏好，本地持久化）：随每次请求上行，后端据此决定注入与工具下发。
  // 云端=用户画像（服务端存储）；本地=项目记忆（.nova/memory/project.md，本机存储）。
  MEMORY_CLOUD_ENABLED: 'nova_memory_cloud_enabled',
  MEMORY_LOCAL_ENABLED: 'nova_memory_local_enabled'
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
/** 项目记忆的客户端工具名：接收「项目记忆」开关控制（关掉时连 schema 都不下发）。 */
export const MEMORY_CLIENT_TOOL_NAMES = ['save_project_memory', 'read_project_memory'] as const

export const CLIENT_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description:
        '读取指定路径的文件内容。文件较大时分页返回：结果首行给出「行 起始-结束 / 共 N 行」，' +
        '未读完会提示下一页的 offset。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '文件的绝对路径'
          },
          offset: {
            type: 'number',
            description: '起始行号（从 1 开始），缺省 1；读取超长文件的后续部分时按提示传入'
          },
          limit: {
            type: 'number',
            description: '最多读取的行数，缺省 2000（同时受单次 4 万字符上限约束）'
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
      description:
        '在系统终端中执行命令。连续 20 秒无新输出会自动转后台并返回 taskId（不是失败）；' +
        '预计超过 120 秒的命令可直接传 background=true。后台任务用 get_task_output 取输出。',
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
          },
          timeoutMs: {
            type: 'number',
            description:
              '同步等待上限（毫秒，默认 120000，最大 600000）。超时只是转后台，不会杀掉进程'
          },
          background: {
            type: 'boolean',
            description: 'true = 立即返回 taskId，不等待；适合构建、安装、下载等长任务'
          }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_task_output',
      description:
        '查询后台任务的状态与输出。任务已结束会立即返回；仍在运行则最多等 waitMs，' +
        '到期返回当前快照（不是失败）。传 cursor 只取新增输出，避免重复灌入大量日志。',
      parameters: {
        type: 'object',
        properties: {
          taskId: {
            type: 'string',
            description: 'run_command 返回的后台任务 id'
          },
          waitMs: {
            type: 'number',
            description: '最多等多久（毫秒，默认 60000，最大 600000）；到点无新输出就返回快照'
          },
          cursor: {
            type: 'number',
            description: '上次返回的 nextCursor；不传则返回尾部窗口'
          }
        },
        required: ['taskId']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'kill_task',
      description: '终止一个后台任务（连同其子进程），返回最终状态。用户要求停止或命令明显卡死时使用。',
      parameters: {
        type: 'object',
        properties: {
          taskId: {
            type: 'string',
            description: '要终止的后台任务 id'
          }
        },
        required: ['taskId']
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
  },
  {
    type: 'function' as const,
    function: {
      name: 'save_project_memory',
      description:
        '把一条「项目级」长期记忆写入当前项目的 .nova/memory/project.md，随项目走。\n' +
        '只记**代码和文件里读不到**的东西：决策的原因、被否决的方案、反复踩过的坑、约定俗成的做法。\n' +
        '不要记代码里能直接查到的事实（技术栈、目录结构、命令）——打开项目就能看到。\n' +
        '**「以后都」「默认」才记；「这次帮我」不记。**只记反复出现的模式：用户纠正了第二次、\n' +
        '或同一约定被重申，才值得沉淀。\n' +
        '不记：一次性/临时指令、模糊未定的偏好、当前任务状态与产物、本机环境细节（路径、版本号、进程名）、\n' +
        '敏感信息（密码、Token、客户数据）。\n' +
        '用户本人的偏好（语言、代码风格、常用工具）跨项目通用，应当用 save_memory。\n' +
        '标题相同视为同一条记忆并覆盖正文，更新时复用原标题，不要新建近义标题。',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '记忆标题，一句话概括一个记忆点（≤80 字），如「数据库选 MySQL 不用 Postgres」'
          },
          content: {
            type: 'string',
            description: '记忆正文，写清结论与原因（为什么这么定），不要只写结论'
          }
        },
        required: ['title', 'content']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'read_project_memory',
      description:
        '读取当前项目的记忆条目。不传 title 时返回条目清单（标题 + 摘要），用于确认「这个项目记过什么」；' +
        '传了 title 只返回该条正文。清单里有多条相关时，按标题逐个读取正文再作答。',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '可选。指定标题则只返回该条正文；缺省返回全部条目的清单'
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'ask_user',
      description:
        '向用户提出选择题以澄清需求。当任务存在多个都说得通的方向、且选哪个取决于用户偏好时，' +
        '必须先问再动手，不要自行假设。凡是能从代码、文件或上下文查到的事实，一律不要问。' +
        '一次最多 4 题，题目之间必须互不依赖（用户逐页作答，后面的题不能依赖前面的答案）。' +
        '不要自己生成「其他 / Other」类选项，界面已固定提供。' +
        'kind=blocking 表示不给答案就无法开始（如改哪个目录、是否覆盖已有文件）；' +
        'kind=preference 表示几条路都走得通（如重试策略、命名风格）。',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            maxItems: 4,
            description: '要问用户的问题，1-4 条',
            items: {
              type: 'object',
              properties: {
                header: {
                  type: 'string',
                  description: '卡片短标题，不超过 12 个字'
                },
                question: {
                  type: 'string',
                  description: '问题本身，一句话说清要用户决定什么'
                },
                kind: {
                  type: 'string',
                  enum: ['blocking', 'preference'],
                  description:
                    'blocking：不给答案就无法开始；preference：几条路都通，用户不答可自行选最保守方案'
                },
                multiSelect: {
                  type: 'boolean',
                  description: '是否允许多选，缺省单选'
                },
                options: {
                  type: 'array',
                  minItems: 2,
                  maxItems: 4,
                  description: '选项，2-4 个。把推荐项放在第一个，并在 label 末尾加「（推荐）」',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string', description: '选项名，不超过 12 个字' },
                      description: { type: 'string', description: '一句取舍说明，帮助用户判断' }
                    },
                    required: ['label']
                  }
                }
              },
              required: ['header', 'question', 'options']
            }
          }
        },
        required: ['questions']
      }
    }
  },
  {
    type: 'function' as const,
    function: {
      name: 'update_plan',
      description:
        '维护当前任务的执行计划。仅在任务需要 3 个以上独立步骤时使用，单步任务与日常对话不要建计划。' +
        '开始前先列计划，做完一步立刻更新，不要在结尾一次性标记完成。' +
        '没有实际验证通过就不要标 completed，宁可留在 in_progress。' +
        '全量覆盖：每次传完整清单，不传的步骤视为删除。同时只能有一条 in_progress。' +
        '大任务（涉及多文件、含删改操作、预计 5 步以上）在首次列完计划后，' +
        '必须先调用 ask_user 让用户确认计划，再动手。',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            maxItems: 12,
            description: '完整步骤清单，按执行顺序排列',
            items: {
              type: 'object',
              properties: {
                title: {
                  type: 'string',
                  description: '步骤标题，动词开头，一句话'
                },
                activeForm: {
                  type: 'string',
                  description: '同一句话的现在进行时形式，如「正在重构错误处理」，用于进度显示'
                },
                status: {
                  type: 'string',
                  enum: ['pending', 'in_progress', 'completed']
                }
              },
              required: ['title', 'status']
            }
          }
        },
        required: ['steps']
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
 *
 * <p>名单来自工具契约（@shared/toolContract.json），不再手写第二份。</p>
 */
export const DANGEROUS_TOOLS = DANGEROUS_TOOL_NAMES

// Routes
export const ROUTES = {
  LOGIN: '/login',
  REGISTER: '/register',
  CHAT: '/chat',
  SETTINGS: '/settings'
} as const
