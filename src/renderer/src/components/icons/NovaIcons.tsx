import { useId, type FC, type ImgHTMLAttributes, type SVGProps } from 'react'
import novaMarkUrl from '@/assets/nova-mark.png'

/**
 * Nova 自定义图标集 —— 只服务「关键动作」，界面其余部分继续用 Lucide。
 *
 * 为什么要自己画：Lucide 是按 24×24 视框起稿的，缩到 14px 渲染时内部符号只剩
 * 约 3px；更要紧的是原映射里 write_file / edit_file / create_file / delete_file
 * 四个动作全部落到同一个 FileCode 上，时间线因此无法扫读 —— 看不出某一步到底是
 * 写入还是删除。这里按 16×16 视框重新起稿、1.5 描边，动作符号占满内框，
 * 14px 下仍能分辨。
 *
 * 两套图标共存是刻意的：关键动作有自己的语言，通用控件保持与生态一致。
 */

export type NovaIcon = FC<SVGProps<SVGSVGElement>>

/** 统一规格：16 视框、1.5 描边、currentColor、无填充。 */
const Base: FC<SVGProps<SVGSVGElement>> = ({ children, ...rest }) => (
  <svg
    viewBox="0 0 16 16"
    width={16}
    height={16}
    fill="none"
    stroke="currentColor"
    strokeWidth={1.5}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    {...rest}
  >
    {children}
  </svg>
)

// ──────────────────────────────────────────────────────────────────────────
// 模式标识
// ──────────────────────────────────────────────────────────────────────────

/**
 * Code 模式标识：一对尖括号夹一枚四角星。
 *
 * 尖括号给「代码」的语义，居中的四角星是 Nova 的自我记号 —— 比 Lucide 光秃秃的
 * `<>` 更像一个牌子。四角星用直线起稿而非市面上常见的圆角 AI 闪光，避开通用 AI 味；
 * 星的内外半径比取 1:2，14px 下镂空仍立得住，不会糊成一坨。
 */
export const IconModeCode: NovaIcon = (props) => (
  <Base {...props}>
    <path d="M5.6 4 2.6 8l3 4" />
    <path d="M10.4 4 13.4 8l-3 4" />
    <path d="M8 5.8 8.78 7.22 10.2 8 8.78 8.78 8 10.2 7.22 8.78 5.8 8 7.22 7.22Z" />
  </Base>
)

// ──────────────────────────────────────────────────────────────────────────
// 工具动作：文件类动作共用一张文档底板，只换底板里的符号
// ──────────────────────────────────────────────────────────────────────────

const FILE_OUTLINE =
  'M9 2H4.5A1.75 1.75 0 0 0 2.75 3.75v8.5A1.75 1.75 0 0 0 4.5 14h7a1.75 1.75 0 0 0 1.75-1.75V6.25z'
const FILE_FOLD = 'M9 2v3.5a.75.75 0 0 0 .75.75h3.5'

/** 读取文件：文档 + 内容行。 */
export const IconToolRead: NovaIcon = (props) => (
  <Base {...props}>
    <path d={FILE_OUTLINE} />
    <path d={FILE_FOLD} />
    <path d="M5.6 9.3h4.8M5.6 11.8h3.1" />
  </Base>
)

/** 写入文件：文档 + 落入箭头。 */
export const IconToolWrite: NovaIcon = (props) => (
  <Base {...props}>
    <path d={FILE_OUTLINE} />
    <path d={FILE_FOLD} />
    <path d="M8 8v5.3M5.9 11.2 8 13.3l2.1-2.1" />
  </Base>
)

/** 编辑文件：文档 + 铅笔。 */
export const IconToolEdit: NovaIcon = (props) => (
  <Base {...props}>
    <path d={FILE_OUTLINE} />
    <path d={FILE_FOLD} />
    <path d="M5.5 13l.5-2 4-4 1.5 1.5-4 4z" />
  </Base>
)

/** 创建文件：文档 + 加号。 */
export const IconToolCreate: NovaIcon = (props) => (
  <Base {...props}>
    <path d={FILE_OUTLINE} />
    <path d={FILE_FOLD} />
    <path d="M8 8.3v5M5.5 10.8h5" />
  </Base>
)

/** 删除文件：文档 + 叉。用叉而不是减号 —— 减号在文档里会被读成一行文字。 */
export const IconToolDelete: NovaIcon = (props) => (
  <Base {...props}>
    <path d={FILE_OUTLINE} />
    <path d={FILE_FOLD} />
    <path d="M6.1 8.9l3.8 3.8M9.9 8.9l-3.8 3.8" />
  </Base>
)

/** 搜索文件：文档 + 放大镜。 */
export const IconToolSearch: NovaIcon = (props) => (
  <Base {...props}>
    <path d={FILE_OUTLINE} />
    <path d={FILE_FOLD} />
    <circle cx="7.2" cy="9.6" r="2.05" />
    <path d="M8.65 11.05l1.85 1.85" />
  </Base>
)

/**
 * 执行命令：独立终端，不套文档底板。
 * 非文件类动作脱离底板家族，是刻意的 —— 它碰的不是文件，形状上也该自己一类。
 */
export const IconToolCommand: NovaIcon = (props) => (
  <Base {...props}>
    <rect x="2" y="3" width="12" height="10" rx="1.75" />
    <path d="M5.2 6.6l1.9 1.9-1.9 1.9M8.6 10.6h2.6" />
  </Base>
)

/** 浏览目录：文件夹。 */
export const IconToolListDirectory: NovaIcon = (props) => (
  <Base {...props}>
    <path d="M3.75 13A1.75 1.75 0 0 1 2 11.25V6.25A1.75 1.75 0 0 1 3.75 4.5h2.65l2.1 1.9h3.75A1.75 1.75 0 0 1 14 8.15v3.1A1.75 1.75 0 0 1 12.25 13z" />
  </Base>
)

/** 未知工具的兜底：螺帽。比问号更贴「工具」，也比齿轮在 14px 下更立得住。 */
export const IconToolGeneric: NovaIcon = (props) => (
  <Base {...props}>
    <path d="M8 2.35l4.9 2.83v5.64L8 13.65l-4.9-2.83V5.18z" />
    <circle cx="8" cy="8" r="1.9" />
  </Base>
)

/** 执行技能：圆角方章内一枚四角星 —— 「能力徽章」，与文件/终端/目录家族形状区分。 */
export const IconSkill: NovaIcon = (props) => (
  <Base {...props}>
    <rect x="2" y="2" width="12" height="12" rx="3" />
    <path d="M8 5.1c.36 1.52 1.38 2.54 2.9 2.9-1.52.36-2.54 1.38-2.9 2.9-.36-1.52-1.38-2.54-2.9-2.9 1.52-.36 2.54-1.38 2.9-2.9z" />
  </Base>
)

const TOOL_ACTION_ICON: Record<string, NovaIcon> = {
  read_file: IconToolRead,
  write_file: IconToolWrite,
  edit_file: IconToolEdit,
  create_file: IconToolCreate,
  delete_file: IconToolDelete,
  run_command: IconToolCommand,
  list_directory: IconToolListDirectory,
  search_files: IconToolSearch,
  run_skill: IconSkill,
  web_search: IconToolSearch,
}

/**
 * 工具名 → 动作图标。ToolCallCard / StepTimeline / ApprovalCard 三处共用这一个
 * 解析器，避免再各自维护一份会悄悄分叉的映射表。
 */
export function toolActionIcon(toolName?: string): NovaIcon {
  if (!toolName) return IconToolGeneric
  return TOOL_ACTION_ICON[toolName] ?? IconToolGeneric
}

// ──────────────────────────────────────────────────────────────────────────
// 工具状态
// ──────────────────────────────────────────────────────────────────────────

/** 成功：圆内对勾。 */
export const IconStatusSuccess: NovaIcon = (props) => (
  <Base {...props}>
    <circle cx="8" cy="8" r="5.4" />
    <path d="M5.2 8.3l1.9 1.9 3.7-4.1" />
  </Base>
)

/** 失败：三角叹号。 */
export const IconStatusError: NovaIcon = (props) => (
  <Base {...props}>
    <path d="M8 2.5 1.85 13.5h12.3z" />
    <path d="M8 6.5v3.2M8 11.85v.01" />
  </Base>
)

// ──────────────────────────────────────────────────────────────────────────
// 检查点类型
// ──────────────────────────────────────────────────────────────────────────

/** 用户消息。 */
export const IconCheckpointUser: NovaIcon = (props) => (
  <Base {...props}>
    <circle cx="8" cy="5.6" r="2.4" />
    <path d="M3.85 13.1a4.15 4.15 0 0 1 8.3 0" />
  </Base>
)

/** 助手回复。 */
export const IconCheckpointAssistant: NovaIcon = (props) => (
  <Base {...props}>
    <rect x="2" y="3.5" width="12" height="8" rx="2" />
    <path d="M5.4 11.5v2.6l3.1-2.6" />
  </Base>
)

/** 工具执行完成：环内对勾。用圆环把「一个时间点」框住，与工具动作图标区分开。 */
export const IconCheckpointTool: NovaIcon = (props) => (
  <Base {...props}>
    <circle cx="8" cy="8" r="5.15" />
    <path d="M5.65 8.2l1.6 1.6 3.1-3.4" />
  </Base>
)

/** 回溯分支：Y 形分叉。回溯功能全用它，不再混用 Lucide GitBranch。 */
export const IconCheckpointFork: NovaIcon = (props) => (
  <Base {...props}>
    <path d="M8 2.75V6.25M8 6.25 4.85 9.4v3.85M8 6.25l3.15 3.15v3.85" />
  </Base>
)

// ──────────────────────────────────────────────────────────────────────────
// 产物
// ──────────────────────────────────────────────────────────────────────────

/** 产物 / 文件变更：叠层。 */
export const IconArtifact: NovaIcon = (props) => (
  <Base {...props}>
    <path d="M8 1.9l5.9 3.1L8 8.1 2.1 5z" />
    <path d="M2.1 8.1 8 11.2l5.9-3.1" />
    <path d="M2.1 11.2 8 14.3l5.9-3.1" />
  </Base>
)

// ──────────────────────────────────────────────────────────────────────────
// 钱包
// ──────────────────────────────────────────────────────────────────────────

/**
 * 钱包：主体皮袋 + 右侧搭扣口袋 + 扣点。
 * 不套文件/终端底板家族 —— 它是资金入口，形状自成一类，14px 下也认得出来。
 */
export const IconWallet: NovaIcon = (props) => (
  <Base {...props}>
    <rect x="2" y="4.2" width="12" height="7.6" rx="2" />
    <path d="M11.4 6.6H14v3.8h-2.6a1.9 1.9 0 0 1 0-3.8Z" />
    <circle cx="11.7" cy="8.5" r="0.6" />
  </Base>
)

// ──────────────────────────────────────────────────────────────────────────
// 品牌标
// ──────────────────────────────────────────────────────────────────────────

/** {@link IconNovaMark} 的属性：它渲染的是位图，不是 SVG。 */
export type NovaMarkProps = ImgHTMLAttributes<HTMLImageElement>

/**
 * Nova 品牌标。
 *
 * 素材取自设计原图《玻璃质感渐变星芒应用图标.png》：入库前已裁到白色圆角方章
 * 的边界，并把方章之外的部分（外圈辉光与四周留白）置为透明，产物见
 * `src/assets/nova-mark.png`。
 *
 * 用位图而非矢量：这枚标带玻璃质感、内阴影与渐变高光，描边式重画会失真。
 * 它也因此不套 {@link Base} —— 品牌标是彩色实心的，既不着 currentColor、
 * 也不按 16 视框起稿，与上面那套动作图标属于两个体系。
 */
export const IconNovaMark: FC<NovaMarkProps> = ({ className, ...rest }) => (
  <img
    src={novaMarkUrl}
    alt=""
    aria-hidden="true"
    draggable={false}
    className={className}
    {...rest}
  />
)

/**
 * Nova 星标：四角星芒 + 应用图标同款蓝→青渐变。用作消息导航的刻度。
 *
 * 形状与配色都取自应用图标右上角那枚星芒（实测渐变为左蓝 #00BEFB → 右青 #0BFEEF），
 * 四角对称、凹边收腰。与 {@link IconNovaMark} 一样不套 {@link Base}：它是彩色实心的
 * 记号，不着一 currentColor，也不按 16 视框起稿。
 *
 * 渐变 id 逐实例生成：一页里会渲染十几枚星标，id 撞车时浏览器会把 `url(#id)` 都解析到
 * 第一处，依赖这种巧合太脆。
 */
export const IconNovaStar: NovaIcon = (props) => {
  const gradientId = `novaStar-${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  return (
    <svg
      viewBox="0 0 32 32"
      width={32}
      height={32}
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <defs>
        <linearGradient
          id={gradientId}
          x1="5"
          y1="22"
          x2="27"
          y2="10"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#00BEFB" />
          <stop offset="1" stopColor="#0BFEEF" />
        </linearGradient>
      </defs>
      <path
        d="M16 2C16.7 10.4 21.6 15.3 30 16 21.6 16.7 16.7 21.6 16 30 15.3 21.6 10.4 16.7 2 16 10.4 15.3 15.3 10.4 16 2Z"
        fill={`url(#${gradientId})`}
      />
    </svg>
  )
}
