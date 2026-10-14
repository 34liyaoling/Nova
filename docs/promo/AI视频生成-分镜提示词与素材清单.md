# Nova 宣传视频 —— AI 视频生成方案：分镜提示词 + 素材清单

> 策略：**真实截图做首帧（图生视频），AI 只做运镜与光影；概念镜头纯生成；所有中文文字一律后期烧字幕**。
> 不让 AI 画一个像素的界面和文字——这是本方案不可违背的原则。
> 成片目标：约 70 秒，16:9，1080p，共 8 个镜头。

---

## 一、总体管线（谁做什么）

```
① 真实截图（你截 / 官网部分我截）
        ↺ 图生视频（你在 AI 平台提交本文件里的提示词）
   ② 8 条 AI 动态片段（每镜抽卡 3–4 次选最好）
        ↺ 我（本地 ffmpeg）
   ③ 转场 + 烧中文字幕 + 片头 logo + 背景乐 = 成片
```

**为什么截图而不是录屏**：截图没有时间压力，窗口状态随便摆，鼠标不用演；AI 给静态 UI 加上缓慢推拉和呼吸光，观感和高级录屏一样，但零失误、可无限重来。

---

## 二、你需要向视频 AI 提交的素材（总清单）

### A. 真实界面截图 —— 你截，共 8 张（命名即文件名）

**截图统一规范（每张都要满足）：**

- 1920×1080、系统缩放 100%、PNG；用 `Win + Shift + S` 矩形截图，**截全屏**（任务栏已自动隐藏、桌面图标已隐藏）。
- Nova 窗口**不要最大化**，约 1440×900 居中，四周留出深色画布。
- 截图前把鼠标移出画面；输入法切英文；开勿扰、退微信/QQ。
- **演示工程用干净假名**（如 `demo-shop`），路径里不能出现你的真实姓名/公司名。
- **左侧「最近任务」列表要干净**：里面若有真实对话标题会暴露隐私，先新建任务或清掉。
- 全部在**同一个新建任务**里截，保证 8 张图视觉连续。

| 文件名 | 画面状态（怎么摆出来） |
|---|---|
| `P1_empty.png` | 新建任务后的**空态页**：四个快捷入口（应用开发/项目理解/游戏创意/工具脚本）完整可见 |
| `P2_workspace.png` | 已点「选择文件夹（可选）」选中 `demo-shop`，侧栏目录树展开 1–2 层，工作目录路径清晰 |
| `P3_run_1.png` | 发送任务后**第 1–2 步**：时间线刚冒出「思考 / read_file」 |
| `P3_run_2.png` | 执行到**中段**：时间线有 4–5 步（read_file / edit_file 交错） |
| `P3_run_3.png` | 执行到**后段**：7–8 步，快到完成 |
| `P4_approval.png` | **审批卡弹出**：「需要审批」标题 + 操作目标 + 「允许 / 拒绝」按钮完整清晰 |
| `P5_done.png` | **完成态**：底部完成卡片（N 个文件已修改之类）+ 正文完整 |
| `P6_artifacts.png` | 右栏「**产物汇总**」或「**历史检查点**」列表滑出的状态 |

> P3 的三张图是同一会话的不同进度时刻——隔几秒各截一张即可，不需要任何剪辑动作。
> P4 若当前任务流程里不弹审批卡，就发一个必然触发写文件/跑命令的任务（例如"新建一个 README.md 并写入项目说明"）。

### B. 官网截图 —— 我来截，不用你管

- `W1_hero.png`：`http://localhost:5174/` 首屏（含标题「设计，从一句话开始」）。
- `W2_download.png`：`#download` 下载区（「免费下载 Windows 版」）。
- 用无头 Chrome 1920×1080 直出，确认后随本方案一起交付。

### C. 品牌素材 —— 仓库里已有，直接提交

| 素材 | 路径 | 用途 |
|---|---|---|
| 社交封面（品牌视觉基准） | `website/public/og-cover.png` | 概念镜头的**风格参考图** |
| 品牌矢量稿 | `website/public/og-cover.svg`、`website/src/assets/icon.svg` | 我后期渲染透明 logo 叠加层 |
| 品牌色 | azure `#2B7FE8`、leaf `#16B173`、iris `#8B89FF`、honey `#F2B457` | 写进每条提示词 |

### D. 风格关键帧 —— 1 张，决定全片调性

先在 AI 平台**文生图**生成一张静态关键帧（提示词见 A1），满意后：
- A1 直接拿它图生视频；
- **其余每个镜头都把它作为"风格参考图"一并提交**（Seedance 2.5 / 即梦支持多图参考），保证 8 个镜头光影色调统一。

### E. 不需要提交的

- ❌ 任何台词、slogan、字幕——AI 生成中文字必乱码，全部我后期烧。
- ❌ logo 图形也别让 AI 画（必变形），片头片尾的 Nova Mark 我后期叠。
- ❌ 不需要配音素材，音轨后期单独处理。

---

## 三、分镜提示词（8 镜）

> 每条都给了**中文版**（即梦 / 可灵 / Seedance 直接用）和**英文版**（Runway / Veo 备用）。
> 平台参数统一：16:9、1080p（只有 720p 就选 720p，我后期放大锐化）、**运动强度/幅度调到最低档**、每镜 5 秒、每镜抽卡 3–4 次。

### 镜头 A1 · 品牌开场（0:00–0:05）纯文生，无首帧

- **提交素材**：无（先生成静态关键帧，满意后图生视频）；可附 `og-cover.png` 作风格参考。
- **中文提示词**：
  > 深色设计工作室的抽象空间：一张淡蓝灰色工程网格纸平面向黑暗中延伸，两团柔和光球——一团蔚蓝色（#2B7FE8）、一团翡翠绿（#16B173）——缓慢漂移并汇合，绽放成细密的发光粒子，镜头缓慢优雅推进，体积光，轻微变形宽银幕光斑，深黑色背景，极简高级，电影感品牌片头，5 秒。**画面中绝对不要出现任何文字、字母、数字、logo。**
- **English**:
  > Abstract opening in a dark design studio: a faint blue-gray engineering grid-paper plane receding into darkness, two soft light orbs — one azure (#2B7FE8), one emerald (#16B173) — drift together and bloom into fine glowing particles, slow elegant camera push-in, volumetric light, subtle anamorphic lens streak, deep blacks, minimal premium tech aesthetic, cinematic brand ident, 5 seconds. Absolutely no text, no letters, no numbers, no logo.
- **后期**：我叠 Nova Mark + 字幕「Nova · 桌面 AI 设计智能体」。

### 镜头 A2 · 官网首屏（0:05–0:13）图生视频

- **提交素材**：首帧 `W1_hero.png` + 风格关键帧参考。
- **中文提示词**（所有 UI 镜头通用「界面冻结」指令）：
  > 输入图片是一张真实软件界面截图，必须作为首帧并在整段视频中**像素级保持一致**。不要重绘、移动、增加或删除任何界面元素、图标、窗口与文字；所有已有文字必须静止、清晰、零变形。镜头只做极缓慢平滑的推进（8 秒内从 100% 放大到 105%），带几乎不可察觉的轻微上移；窗口边缘有极淡的蔚蓝色环境反光。平面屏幕，无三维翻转，无分层视差。不要鼠标指针、人手、弹窗、文字变化、界面融化或扭曲、水印。
- **English**:
  > The input is a real software screenshot and must remain pixel-identical as the first frame throughout. Do not redraw, move, add, or remove ANY UI element, icon, window, or text; all existing text stays frozen, crisp, undistorted. Camera only: extremely slow smooth push-in (100%→105% over 8s) with a barely perceptible upward drift; faint azure ambient reflection on window edges. Flat screen, no 3D tilt, no layer parallax. No cursor, hands, popups, text changes, morphing, warping, or watermark.
- **字幕**：`设计，从一句话开始`

### 镜头 A3 · 空态四入口（0:13–0:21）

- **提交素材**：首帧 `P1_empty.png` + 风格关键帧。
- **提示词**：同上「界面冻结」指令（中文版直接复制，8 秒）。
- **后期**：我在四个入口卡片上依次加**高亮框**（AI 不要做高亮，避免它重绘卡片）。
- **字幕**：`不是对话框，是会动手的智能体`

### 镜头 A4 · 选择工作目录（0:21–0:29）

- **提交素材**：首帧 `P2_workspace.png` + 风格关键帧。
- **提示词**：「界面冻结」指令；镜头推进中心偏向**左侧目录树**（100%→106%，落幅停在目录树上）。
- **字幕**：`打开就懂：读真实文件，工程约定跨会话复用`

### 镜头 A5 · 任务执行中（0:29–0:44）三段拼接，每段 5 秒

- **提交素材**：首帧依次为 `P3_run_1.png` → `P3_run_2.png` → `P3_run_3.png`，各配风格关键帧。
- **提示词**：三段都用「界面冻结」指令（每段 5 秒、100%→104%）。
- **后期（关键）**：三段之间我做**交叉淡入**，视觉上就是时间线一步步长出来——进度变化靠真实截图，不靠 AI 编。
- **字幕**：`会动手：写文件、跑命令、跑测试，单任务最多自循环 50 轮`

### 镜头 A6 · 审批卡（0:44–0:52）

- **提交素材**：首帧 `P4_approval.png` + 风格关键帧。
- **中文提示词**：
  > 「界面冻结」指令同上。镜头缓慢推向审批卡中央的主按钮（8 秒 100%→108%，落幅按钮居中），主按钮周围有一次极柔和的呼吸光晕（光强缓慢起伏，不改变按钮形状、颜色与文字）。其余界面元素完全静止。禁止鼠标指针、点击动作、文字变化、界面变形、水印。
- **English**：同上，追加 `slow push-in centering the primary button (100%→108%), one very soft breathing glow around it without changing its shape, color, or label; no cursor, no click, no morphing.`
- **字幕**：`随时叫停：危险动作先请示，300 秒无响应自动取消`

### 镜头 A7 · 产物与检查点（0:52–1:00）

- **提交素材**：首帧 `P6_artifacts.png`（若 P5/P6 内容差异大，可像 A5 一样拆两段，各 5 秒）。
- **提示词**：「界面冻结」指令，镜头缓慢横移或轻推（100%→105%）。
- **字幕**：`每回合可回溯 · 改动全程留痕`

### 镜头 A8 · 片尾（1:00–1:06）图生视频

- **提交素材**：首帧 `W2_download.png` + 风格关键帧。
- **提示词**：「界面冻结」指令，镜头缓慢推到「免费下载」按钮区域（100%→106%）。
- **后期**：最后 1 秒我淡出到 A1 的深色底，叠 Nova Mark、网址、字幕。
- **字幕**：`Nova · Windows 10/11 · www.thenova.fun`

---

## 四、通用负向提示词（每条都附上）

**中文**：
> 变形文字、乱码、错别字、编造的字母数字、虚假界面控件、界面融化闪烁、窗口错位、鼠标指针、人手、手机、水印、logo 变形、过曝、画面抖动、卡顿、低清晰度、卡通感、真人出镜、多余弹窗

**English**:
> distorted text, gibberish letters, fake characters or numbers, invented UI controls, morphing or melting interface, flickering, misaligned windows, mouse cursor, hands, phone, watermark, deformed logo, overexposure, shaky camera, stutter, low resolution, cartoonish style, real people, extra popups

---

## 五、平台选择与操作建议

| 平台 | 适合度 | 说明 |
|---|---|---|
| **即梦 AI**（jimeng.jianying.com，网页版） | ★ 首选试水 | 中文提示词原生支持，图生视频直接传首帧，运动幅度调最低，免费额度够抽卡 |
| **火山方舟 Seedance 2.5** | ★ 正式出片 | 多图参考（首帧+风格帧）、单段最长 30 秒、中文理解最好；要 API Key，**给我 Key 我可以写脚本批量跑 8 个镜头** |
| 可灵 | 备选 | 首尾帧功能强，英文/中文均可 |
| Runway / Veo | 备用 | 质感好但要用英文提示词，中文界面同样靠后期 |

操作要点：
1. **A1 先做**：关键帧满意了全片调性才定得下来。
2. 每个镜头同一提示词抽 3–4 次，UI 镜头的筛选标准只有一条：**界面文字一个像素都没变**。
3. 发现 AI 改了界面布局/文字，不要将就——降运动强度重抽，或在提示词里把 "pixel-identical" 要求再加粗复述一遍。
4. 8 条成片下载后统一放进 `Nova/docs/promo/ai-clips/`，命名 `A1.mp4 … A8.mp4`，剩下的交给我。

---

## 六、字幕与台词映射（后期我用，供你确认文案）

| 镜头 | 字幕（最终以此为准，可改） |
|---|---|
| A1 | Nova · 桌面 AI 设计智能体 |
| A2 | 设计，从一句话开始 |
| A3 | 不是对话框，是会动手的智能体 |
| A4 | 打开就懂：读真实文件，工程约定跨会话复用 |
| A5 | 会动手：写文件、跑命令、跑测试，单任务最多自循环 50 轮 |
| A6 | 随时叫停：危险动作先请示，300 秒无响应自动取消 |
| A7 | 每回合可回溯 · 改动全程留痕 |
| A8 | Nova · Windows 10/11 · www.thenova.fun |

> 旁白台词仍沿用《演示视频-录屏脚本与台词.md》§3 的 7 句连读版（真人录音或 TTS 二选一，待定）。
