# Nova 宣传片 · 设计 spec（video-shotcraft 共同创作）

> 本文件是共同创作的单一事实源：产品简报 → 需求决策 → 视觉 token → 视觉方向 → 镜头映射 → 分镜。
> 终检（final-review）以此文件为审查基准。更新规则：只追加「已确认」区块，不删改历史判断。

## 0. 模式与流程

- 模式：**共同创作**（用户 2026-10-16 选择）
- 流程：guided-free-creation 阶段 0–3 确认 → pipeline.md 阶段 4–7 执行
- 成片工程目录：待分镜放行后创建（建议 `D:/Nova_k/Nova/promo-video/`，自带 .gitignore）
- 旧方案参考（叙事骨架来源，不推翻）：
  - `Nova/docs/promo/AI视频生成-分镜提示词与素材清单.md`（8 镜 + 字幕表 + 截图规范）
  - `Nova/docs/promo/演示视频-录屏脚本与台词.md`（7 镜 + S4b 备选 + 7 句旁白连读版）

## 1. 产品简报（已确认）

| 项目 | 判断 | 依据 |
|---|---|---|
| 项目定位 | 桌面 AI 设计智能体：不是聊天框，是能读工程、动手改文件的 Agent | package.json 描述；官网 hero「设计，从一句话开始」 |
| 目标用户 | 有工程目录的开发者 / 设计师 / 独立开发者，Windows 用户 | Electron 桌面端；官网仅 Windows 下载；功能围绕工程 |
| 视频用途 | 产品宣传片：官网 / 发布渠道展示，导向下载转化 | 用户请求；官网有下载区；thenova.fun 备案已完成 |
| 核心卖点 | ① 打开就懂（读真实工程）② 会动手（50 轮自循环）③ 随时叫停（审批卡）④ 每回合可回溯 | 旧方案字幕表 + 客户端组件（时间线/审批卡/检查点） |
| 必须展示的功能 | 空态四入口、选工作目录、任务执行时间线、审批卡、产物汇总/检查点、子代理并行 | 旧方案 P1–P6 + S4b |
| 可用页面/状态 | 客户端 6–8 个状态（dev 5173）+ 官网 hero/下载区（dev 5174） | 旧方案截图清单；本地可起服务 |
| 首屏主张 | 「设计，从一句话开始」+「Nova · 桌面 AI 设计智能体」 | 官网 hero 原文；旧方案 A1/A2 字幕 |
| 数据合规口径 | 全部虚构演示工程（demo-shop 假名）；最近任务清空；禁真实对话/密钥/个人信息 | 旧方案截图规范；项目安全约定 |

## 2. 需求到执行决策表（已确认）

| 已确认需求 | 用户决策 | 执行范围 | Agent 推荐 |
|---|---|---|---|
| 时长/镜头范围 | **90s 完整版（9 镜）**：8 镜骨架 + 子代理并行插中段 | 镜头数、字幕密度、构图 | 1920×1080 @ 30fps（卡拍网格按 30fps） |
| 旁白 | **TTS 配音** | 音频管线、字幕措辞 | TTS 轨后期混音；字幕同时保留（无声可看） |
| BGM | **自带节奏 BGM（卡拍）** | 节奏分析前置、分镜帧号、交付两版 | 先 librosa 节奏分析（真实 BPM+鼓点）再定分镜；终渲交付带 BGM + 无 BGM（保留 SFX）两版 |
| 数据合规 | 虚构演示工程 | 采集、mock、终检 | demo-shop 假名；预检已过（官网无敏感数据） |

## 3. 视觉 token（已从官网源码 + computed styles 提取，2026-10-16 预检）

**色彩**（`website/tailwind.config.js`，computed 实证）：
- 画布底 base `#080B12`；正文 ink `#EAF0F9`（soft `#B4C0D3` / mute `#8C99AD` / faint `#79869A`）
- 发丝线 line `#1B2536` / strong `#2C3A50`
- 表面四档 surface `#131A27` / mist `#0D131F` / sunken `#1B2434` / blue `#0C1826` / green `#0A1A15`
- 品牌 azure 500 `#2B7FE8`（300 `#7CB6FF` 文字级 / 400 `#4E9BF7`）/ leaf 500 `#16B173` / iris `#8B89FF` / honey `#F2B457`

**字体**（自托管，`website/public/fonts/`）：
- 显示标题：**Nova Serif**（思源宋体子集，可变 200–900）——实测 hero h1 = 80px / 500 / lh 1.12 / ls -1.76px
- 正文：Inter（拉丁）+ Nova Sans SC（中文），unicode-range 分区
- 标签/路径/代码：JetBrains Mono——eyebrow 实测 11px / ls 2.2px / azure-300 / uppercase

**材质**（`website/src/index.css`）：
- canvas-grid 48px 白 4.5%；grid-paper 64px 白 5% + 径向遮罩（hero）；dot-field 18px 白 11%
- grain：SVG feTurbulence 噪点，soft-light，opacity 0.3
- wash 三件套：blue `rgba(43,127,232,.3)` @16% 8% / green `rgba(22,177,115,.22)` @88% 20% / violet `rgba(139,137,255,.16)` @62% 96%
- artboard：inset 上亮下暗做"画板厚度"

**动效 token**：ease-standard `cubic-bezier(.2,0,0,1)` / decelerate `cubic-bezier(.05,.7,.1,1)` / spring `cubic-bezier(.34,1.25,.64,1)`；riseIn 700ms / drift 9s / floaty 11s / caret 1.05s / pulseRing 2.4s / sheen 5.5s

## 4. 预检采集物（临时，styleframe 用）

- `precheck/W1_hero.png` 3840×2160（官网 hero，含 palette/typography 面板）
- `precheck/W2_download.png` 3840×2160（下载区，OS tabs + 系统要求）
- 合规结论：官网为公开营销内容，无敏感数据，可直接用于 styleframe
- 客户端截图（P1–P6）未采——按流程留待分镜放行后全量采集（需 demo-shop 演示工程）

## 5. 视觉方向（已确认：方向三「光迹契约」）

- **方向**：光迹契约 Trace of Light（用户 2026-10-16 从三方向中选定）
- **主张**：azure/leaf/iris/honey 品牌四色光迹在深色空间划出「思考→执行→确认→交付」路径；
  光在「契约之门」停下（审批卡 = 光停下来等你确认），随后界面浮现；收尾粒子汇聚成字标
- **tokens 取舍**：底色比官网 base `#080B12` 再深一档（`#05070D`）做电影感；界面/字卡
  材质完全继承官网（Nova Serif 标题 / Inter+Nova Sans 正文 / JetBrains Mono 眉标 /
  grid-paper 64px / grain / wash / artboard 描边）；光效色仅限品牌四色，不引入第五色
- **styleframe 结论**（`styleframe/styleframe.html` + KF1/KF2/KF3 PNG，2x）：
  - KF1 品牌开场：网格纸平面 + azure/leaf 双色光球汇合 + 粒子绽放 + 变形宽银幕光斑 + serif 字标
  - KF2 核心功能：光迹自左入画 → 契约之门（允许/拒绝，允许 pill 呼吸光）→ artboard 浮现
    真实界面（占位为官网 hero，正式版替换为客户端截图）+ mono 步骤条
  - KF3 品牌收尾：粒子上收 → serif「Nova」大字 + azure halo + sparkle → CTA 免费下载
- **待制作期兑现**：光迹/粒子的运动参数（速度、密度、汇聚节奏）在 Remotion 实现期按
  aesthetic-rules 调校，styleframe 只锁静态视觉语言

## 6. 功能到镜头映射（待视觉方向确认后填写）

## 7. 最终分镜（待映射确认后填写）

## 8.  Gallery 镜头卡记录（待映射确认后填写）
