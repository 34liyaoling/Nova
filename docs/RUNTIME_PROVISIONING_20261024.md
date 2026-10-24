# Nova 本机运行时供给方案（Python / Node / Java）

> 版本：2026-10-24 · 状态：待评审 · 影响面：Nova 客户端 + llm_Server（**1 个 DTO 字段 + 1 个装配点**，见 §6.3）

---

## 0. 一页摘要

**问题**：`run_command` 直接在用户机器上 `exec`（`fileHandlers.ts:1512`），用户没装 Python / JDK / Node 时，Agent 的任务链会断在最基础的一步，且错误信息对非技术用户不可解释。

**方案**：**两条供给线 + 一层治理**（云端沙箱已决定不做，见 D8）

| 线 | 供给方式 | 覆盖 | 增量体积 |
|---|---|---|---|
| L0 系统自带 | PowerShell 5.1 / .NET / cmd + Electron 内含 Node | 文本处理、文件操作、纯 JS 脚本 | **0** |
| L1 应用私有 | 随包 `uv.exe`，首次用到时拉 CPython 到私有目录 | 数据分析、Excel、图表、文档转换（约 80% 真实需求） | 包 **+30MB**，用户首次用到 **+~21MB 下载 / 67MB 磁盘** |

**三个关键取舍**（都有代价，先说清楚）：

1. **Python 用 uv 引导，不随包塞解释器。** 换来安装包只 +30MB；代价是首次用到必须联网。
2. **不在安装包里带 JDK，也不做云端兜底。** 换来包体干净、不碰用户文件出境；代价是 **Java / Linux 类任务直接不支持**，必须靠文案说清楚（§9）。
3. **不改写模型生成的命令，只注入 PATH。** 换来行为透明可预测；代价是 PATH 顺序策略必须做对，否则会踩到用户自己的环境。

**模型侧机制**：环境信息**不做成工具**，而是启动时探测一次、作为上下文里的常驻块注入（§6）。代价是多一次后端发版（1 个 DTO 字段 + 1 个装配点），收益是不花额外往返、不依赖模型记得调工具。

**方案已定稿**：八条不再讨论的决策见 **§14**，接口签名见 §14.1。**但 §15 修正了其中两条实现细节**（探测不 spawn、注入点下沉），与前面冲突时以 §15 为准。看这份文档只需要看 §0、§6、§14、§15 四节。

**不做什么**（明确排除，理由见 §9）：不做云端沙箱、不 winget/choco 静默安装、不 `pip install` 进用户系统 Python、不依赖 Microsoft Store 的 `python.exe` 别名、不把 Pyodide 当主力。

---

## 1. 现状与约束（基于代码，非推测）

| 事实 | 位置 | 对方案的影响 |
|---|---|---|
| 命令在**本机主进程**执行，`exec` + `cwd` = 沙箱根 | `fileHandlers.ts:1485-1547` | 运行时必须是本机可执行的 |
| 子进程 env 目前只加了 `PYTHONIOENCODING` | `fileHandlers.ts:1509` | **PATH 注入的唯一改动点就在这里** |
| Windows 前置 `chcp 65001`，输出按 UTF-8→GBK 探测解码 | `fileHandlers.ts:1499-1500` | 下载/安装过程的日志同样走这条链路，无需另做编码处理 |
| 已有取消链路：会话级取消代际 + 进程树 kill | `fileHandlers.ts:1374-1441` | 下载/安装任务**必须**接入同一套取消语义 |
| 已有沙箱越界确认：`authorize()` + `checkPathInScope()` | `fileHandlers.ts:1567-1601` | 运行时目录在沙箱外 → 安装动作要走授权流程，不能偷偷写盘 |
| 系统提示词在 DB（`internal_prompt` / `agent_system`） | `SystemPromptProvider` | **不能靠改提示词下发环境信息**，否则每台机器一份提示词 → 改由客户端上行、装配层插入（§6） |
| 已有「运行时元数据注入」先例 | `UnifiedStreamService:1052 buildWorkingDirHeader()` | 环境块照这个模式接，不是新机制 |
| 已有 dynamic 段概念（头部连续非 chat 消息，整段替换） | `ConversationCheckpointService:156-201` | 环境块放这一层；但**必须标记 transient**，否则会被 checkpoint 持久化 → 跨设备串味 |
| 工具定义在客户端 | `constants.ts:1-170` | 新增 `environment` 工具是纯客户端改动 |
| IPC 命名规范 `tool:run-command` | `preload/index.ts:72` | 新增通道用 `runtime:*` 前缀 |
| 已有 Ed25519 签名与校验工具链 | `Nova/scripts/sign-update.mjs` | 清单签名直接复用这套姿势，**但用独立密钥** |

---

## 2. 为什么选「uv 引导」而不是内置解释器

调研过的四条路线（详见附录 A）：

| 路线 | 代表 | 结论 |
|---|---|---|
| 随包内置解释器 | WorkBuddy（CPython 3.13.14 / 53MB + node.zip / 37MB 常驻） | 体验最好，但**所有用户**为可能永远不用的能力付 90MB |
| 引导器按需拉 | uv + python-build-standalone（Claude Code 原生包同理，只是它把运行时编进二进制） | **选它**。30MB 换"解释器 + 依赖"两个问题一次解决 |
| 用户自装 + 文档 | Trae（官方 FAQ 要求用户装 Node ≥18、uvx、Docker） | 不适用于非开发者用户 |
| 浏览器内 WASM | Pyodide | 只能纯 Python + 预置 wheel，无真实文件系统 → 仅作降级 |

**选 uv 的决定性理由**（不是"它比较新"）：

1. **自举问题一次解决**。`uv.exe` 是单文件、无运行时依赖，随包发即可；它自己会下载、校验、解压 CPython。若自研下载器，你要自己写清单解析、校验、解压、断点续传——约等于重写半个 uv，且没有生态替你修 bug。
2. **解释器与依赖同一套机制**。`uv run --with pandas script.py` 走 PEP 723 内联依赖，**不产生共享 site-packages**，天然隔离。WorkBuddy 的 `site-packages` 里只有 pip、重依赖工具各自打成独立 exe，本质是同一个结论：共享解释器、隔离依赖。
3. **镜像可配**。`UV_PYTHON_INSTALL_MIRROR` 可指向自有域名，绕开 GitHub 在国内的不稳定；`UV_DEFAULT_INDEX` 可指向国内 PyPI 镜像。这是自研方案要另写一遍的东西。
4. **它就是 python-build-standalone 的官方消费方**。uv、mise、Rye、Bazel rules_python 共用同一份产物，不是野路子。

---

## 3. 目录与版本规范

### 3.1 落点

```
Windows : %LOCALAPPDATA%\Nova\runtimes\
macOS   : ~/Library/Application Support/Nova/runtimes/
Linux   : ~/.local/share/Nova/runtimes/
```

**为什么不用 `app.getPath('userData')`**：userData 在 Windows 映射到 **Roaming** AppData，会被漫游配置文件、企业备份、安全软件反复扫描。几十上百 MB 的不可再生缓存放 Roaming 是错的。实现上用 `%LOCALAPPDATA%`（缺失时回退 userData），macOS/Linux 用上述固定路径。

### 3.2 结构

```
runtimes/
├── layout.json                  # schemaVersion + 各运行时当前版本指针
├── .locks/                      # 安装互斥锁（避免双实例并发解压）
│   └── python.lock
├── python/
│   ├── current                  # 纯文本，内容形如 cpython-3.13.12-windows-x86_64-none
│   └── versions/
│       └── cpython-3.13.12-windows-x86_64-none/
│           ├── python.exe
│           └── Lib/site-packages/   # 只应有 pip
├── node/
│   ├── current
│   └── versions/
│       └── 22.22.2/
├── jre/
│   ├── current
│   └── versions/
│       └── temurin-17.0.x/
├── probe.json                   # 环境探测缓存（见 §4）
└── packages/                    # uv 的包缓存（UV_CACHE_DIR 指这里）
```

**三条硬规则**

1. **版本目录永不原地覆盖**。升级 = 装新版本目录 + 改 `current` 一个字；回滚 = 把 `current` 改回去。这条照抄 WorkBuddy（`binaries/python/versions/current`）。
2. **`current` 是唯一事实源**。所有调用方只读 `current` 再拼绝对路径，不写死版本号。
3. **安装必须持锁**。锁文件 + 进程 pid + 5 分钟超时强拆；拿不到锁就等待并复用别人装好的结果（不要报错）。

### 3.3 为什么不用符号链接（与 WorkBuddy 的差异）

WorkBuddy 的 `python/versions/3.13.12` 是指向安装目录 `resources/vendor/python` 的符号链接——因为它的运行时**随包发**，链接能让 App 升级时运行时自动跟着换，省掉一次复制。

Nova 的 L1 运行时是**下载来的**（不随包），没有"安装目录里的原件"可链，直接落 `versions/<ver>/` 即可。**唯一例外**：若将来做企业离线包（P2），离线包解压到 `versions/<ver>/`，同样不需要链接。

---

## 4. 环境探测

### 4.1 探测什么

| 目标 | 探测顺序 | 说明 |
|---|---|---|
| Python | `runtimes/python/current` → `PATH` 中 `python`/`python3` → 注册表 `HKCU/HKLM\SOFTWARE\Python\PythonCore\*\InstallPath` | 排除 `WindowsApps\python.exe` |
| Node | Electron 自带（`process.execPath` + `ELECTRON_RUN_AS_NODE`）→ `runtimes/node/current` → `PATH` 中 `node` | 见 §4.3 |
| Java | `JAVA_HOME` → `PATH` 中 `java` → 常见安装路径 | 不主动下载（P2 才考虑） |
| Git | `runtimes/git/current` → `PATH` 中 `git` | 已有 git 快照功能依赖，顺带探 |

### 4.2 必须排除的假阳性

**`%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe` 是 0 字节的 Store 别名**，一执行就跳微软商店。必须显式跳过：

```
if (resolvedPath.toLowerCase().includes('\\windowsapps\\')) skip;
if (fileSize(resolvedPath) === 0) skip;
```

不排除会导致一个非常恶劣的现象：探测报告"有 Python"，实际执行时弹出商店窗口，模型收到空输出后开始瞎猜。

### 4.3 Node 的真实能力边界

Electron 主进程就是 Node，`ELECTRON_RUN_AS_NODE=1` + `process.execPath` 可执行 JS 脚本——**这条路径零体积、永远可用**。但它**没有 npm/npx**，也不能保证 Node 版本匹配用户项目。

因此 Node 状态分三档，必须如实告诉模型：

| status | 含义 | 模型应该怎么做 |
|---|---|---|
| `electron` | 只能跑纯 JS 脚本 | 可以 `.mjs` 直接执行；**不要**建议 `npm install` |
| `managed` | 私有 Node 完整版（含 npm） | 正常 `npm`/`npx` |
| `system` | 用户系统 Node | 正常使用，但可能是老版本 |
| `missing` | 无（理论上不会发生） | 用 PowerShell 代替 |

### 4.4 缓存与刷新

- `probe.json` 存探测结果，字段含 `probedAt`；TTL **5 分钟**。
- 启动后**异步**探一次并写缓存，不阻塞首屏。
- 失效触发点：安装/卸载运行时后立即失效；命令返回 `ENOENT`/`not found` 时失效并重探（自愈）。
- **绝不**在每条 `run_command` 前同步 spawn 解释器查版本——那是每条命令 +100ms 起的纯浪费。

---

## 5. 执行注入（命令执行链路）

### 5.1 改动点

`fileHandlers.ts:1504-1510` 的 `execOpts.env`，从：

```ts
env: { ...process.env, PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8' }
```

改为：

```ts
env: buildCommandEnv()   // 新增 runtimes/env.ts
```

`buildCommandEnv()` 职责：

1. 计算 PATH 前缀（按运行时优先级排序，见 §5.2）。
2. **幂等**：先剥离本次构建可能残留的旧前缀，再拼接，防止嵌套调用/重试导致 PATH 无限增长（Windows 有 32767 字符上限，踩到就是 `spawn E2BIG`）。
3. 注入 `UV_PYTHON_INSTALL_DIR` / `UV_CACHE_DIR` / `UV_PYTHON_INSTALL_MIRROR` / `UV_DEFAULT_INDEX`，让模型**自己**调用 `uv` 时也走私有目录与镜像，而不是写进 `%LOCALAPPDATA%\uv`。
4. 保留 `PYTHONIOENCODING`（现有行为不能丢）。
5. **剥离继承来的 `PYTHONPATH`**：不主动设置还不够——父进程的 `PYTHONPATH` 一定是别的工具链留下的（IDE、其他 AI 客户端、conda 激活脚本），继承进来会静默改变用户项目的 import 结果；更危险的是有些工具在里面放 `sitecustomize.py` 做全局钩子（本机实测就有），继承等于让用户的 python 跑在别人的钩子上。

### 5.2 优先级策略（默认值与开关）

**默认：系统优先，缺失回退私有。**

> **2026-10-24 补记：这一条此前只写在文档里，代码没落实。**
> 实测发现 `probePython` / `probeGit` 先查私有版再查系统版，且 `env.ts` 无条件把私有目录前置进 PATH，
> 实际效果等于"私有优先"，与 D2 相反。已按下面三处联动修正：
>
> 1. `probe*` 顺序统一为 **system → managed →（node 再退 Electron）→ missing**；系统版生效时附加
>    `当前使用系统版；Nova 私有版 x.y.z 已安装但未启用`，避免"磁盘上有私有版、界面却显示系统自带"被误认为装坏了。
> 2. `managedBinDirs()` 改为**只在探测定为 `managed` 时**才前置私有目录。
> 3. 自动补装闸门收紧为 `status === 'missing' || 'broken'`（原逻辑只要不是 managed 就装，
>    会在系统版明明可用时白下 21MB）。
>
> 设置页同步：python 为 `system` 时不显示安装按钮，否则会出现"点了装、装完也不生效"。
>
> 真机验证（本机系统版与私有版并存）：python / node / git 全部 `system`，
> PATH 中**没有任何私有目录被前置**，环境块渲染为 `python: 3.13 · 系统`。



理由：装了 Python 的用户往往有精心配置的环境（conda、公司内网源、特定 3.9）。若 Nova 用私有解释器覆盖它，模型跑出来的结果与用户自己跑的不一致，模型接着会去"修"用户的代码——这是最坏的一种失败。

设置项（设置 → 运行时）：

- `自动（推荐）`：系统优先，缺失回退私有 ← 默认
- `强制使用 Nova 运行时`：私有优先（适合"我要可复现结果"的用户）
- `只用系统环境`：永不回退（适合开发者，缺了就报错，不偷偷下载）

### 5.3 不改写命令

不做 `python` → `<绝对路径>\python.exe` 的字符串替换。原因：

- 命令里可能有 `python x.py && python y.py`、管道、引号嵌套，正则改写必然漏。
- 改写后用户看到的命令和实际执行的命令不一致，出问题时无法复现。

PATH 注入已经能达到同样效果，且完全透明。

---

## 6. 模型侧契约：上下文常驻「本机环境」区

> 本节为 2026-10-24 修订：原方案是给模型一个 `environment` 工具按需查询，**已废弃**，改为上下文常驻块。

### 6.1 为什么不用工具

不告诉模型"本机有什么"，它会做三件事之一：假设有 Python 然后失败、用 `run_command` 拼一堆探测命令浪费轮次、或者干脆放弃。三者都不可接受。

但**用工具解决是错的**：

- **多一次完整往返**：工具调用 = 一轮 LLM 请求（1–3s）+ token 成本，只为拿一段静态文本。
- **遵从度不可靠**：让模型"写 python 前先调 environment"，实际总有比例的回合会忘，然后直接写 `python xxx` 失败。**能靠架构保证的事，不要交给提示词。**
- **用户看不见**：常驻块能在 UI 上展示"AI 已知的环境"，工具调用只在过程里一闪而过。

**结论：应用启动时探测一次，把结果作为独立 system 消息常驻注入上下文。不做工具。**

### 6.2 落点：复用已有的 dynamic 段

> 这一节的结论不是自创：Claude Code / Cursor / Cline 三家走的是同一套分层，对照见 **附录 B**。

业界成熟做法是**把上下文分成三层，按"变化频率"从前往后排**（Anthropic 官方博客原话：`static content first, dynamic content last`）：

| 层 | 内容 | 变化频率 | 位置 | 缓存效果 |
|---|---|---|---|---|
| T1 静态 | 系统规则正文（含"不要 pip/npm/装 JDK"等**环境规则**）、工具定义 | 永不变 | 最前 | 全局共享（跨会话/跨机器） |
| T2 会话级 | 工作目录、是否 git 仓库 | 每会话一次 | 静态段之后 | 会话内共享 |
| T3 每轮 | 当前时间、文件变更、**环境事实快照**、环境变更事件 | 每轮 | **追加到最后一条用户消息** | 不破坏前缀 |

**关键结论：客户端只注入「事实」（OS / Shell / 运行时清单），追加在最后一条用户消息尾部；不注入任何规则性指令。**

> 原方案把整块放 T2，**这是错的**：事实排在历史之前，一变就拖累整段历史；且含工作目录，换目录即换前缀、跨会话共享归零。完整论证见 **§15.6**。


代码里已有同类先例，不是新机制：

- `UnifiedStreamService:1052 buildWorkingDirHeader()` —— 注释写明「规则正文由数据库 system_prompt 承载，这里**只负责注入运行时环境元数据**（路径）」。环境块是同一职责的自然扩展：从"注入一个路径"到"注入一台机器的运行时快照"。
- `ConversationCheckpointService:156` 定义了 **dynamic 段**（头部连续的非 chat 消息：system / 记忆块 / 裁剪摘要 / 文件块），并明确 dynamic 段**不参与前缀比较、整段替换**。环境块天然属于这一层。

**注入位置：不进 system，也不进 dynamic 段，而是追加在最后一条用户消息的内容尾部**（详见 §15.6）。system 因此保持完全静止——规则正文 + 工作目录 + 工具定义三者字节不变，跨会话、跨工作目录都能命中同一份前缀。


### 6.3 传输：客户端探测，每轮上行，不落库

```
Nova 主进程 probe → 生成事实块文本（字节确定 + envHash）
  → SendMessageRequest.clientEnv（新增 1 字段）
  → LlmService 调网关前：拷贝 messages，把 clientEnv 追加到末条 user 内容
  → 上游（DB / checkpoint / UI 均不含它）
```

**唯一的后端改动（约 30 行）**：

1. `SendMessageRequest` 加 `String clientEnv`（`@Size(max = 2000)`，不需要 `@JsonIgnore`，它是客户端真实上行的）。
2. `LlmService` 调网关前，把 `clientEnv` 追加到**末条 user 消息**的内容尾部分块。**不在 `UnifiedStreamService` 装配层做**——那里是 checkpoint 的输入。
3. 幂等短路：末条 user 内容已以 `## 本机环境` 开头则跳过（`LlmGatewayClient` 内部有重试）。
4. **子代理已覆盖**：`runSubAgent` 自建 `LlmChatRequest` 拿不到 `SendMessageRequest`，因此环境块在建立回合时挂到 `AgentStreamContext.clientEnv`，由子代理构建请求时读取。主链路与子代理现在都能拿到。

> 相比原方案「零后端改动」，这里多一次后端发版。这是常驻方案的必要代价——环境块必须由客户端探测，但组装在服务端的装配层。

### 6.4 陷阱一：前缀缓存会被打死

实测基线：冷启动首条 TTFT 27–30s，命中缓存 <1s（cacheHit > 90%）。

前缀缓存的失效边界是**第一处字节差异**：差异之后的一切都要重算，包括对话历史。所以只要环境块排在历史**之前**，它一变，整段历史的缓存就一起废。

> **这一节已被 §15.6 修正。** 最终做法不是"整块放 system 末尾"，而是拆分：**规则进静态段（永不变化），事实进最后一条用户消息尾部（变化不影响历史）**。下面关于"字节确定"的要求对**两块都适用**，仍然有效。

因此生成必须**字节确定**：

- 字段顺序固定，不随探测完成顺序变化；
- **不写时间戳、不写当前时间、不写磁盘剩余、不写 git 状态、不写进程数**——这些每轮都可能变；
- 包列表排序后输出；路径统一正斜杠；不输出可变长度的缩进；
- 客户端**缓存上一次生成的字符串**：`envHash` 不变就原样复用，不重新拼（防止格式细节抖动）。

允许的变化只有「运行时版本/来源变化」——低频事件，付一次冷启动可接受。

### 6.5 陷阱二：跨设备串味

> **本节已被 §15.2 修正 B 取代**：不再用"独立 system 消息 + transient 标记 + 四处过滤"，而是**根本不进上下文装配**，只在网关调用前对消息拷贝注入。下面的验收方式仍然有效。

`ConversationCheckpointService` 会把装配后的完整上下文（含 dynamic 段）**持久化到服务端**。若环境块被存进去，用户在公司电脑打开家里那台机器的会话，会读到另一台机器的环境——模型据此判断"有 Python"，然后失败。

因此：

- 环境块作为**独立 `LlmMessage(role=system)`**，带 `transient` 标记（或在 `LlmMessage` 上加 `transient` 字段）；
- checkpoint 采集 / delta 序列化时**跳过 transient 消息**；
- `clientEnv` 只存在于请求生命周期内：**不写 DB、不进 checkpoint、不参与记忆抽取**；
- `CompactionService` 裁剪时不得把它算进"可压缩历史"，也不得作为裁剪摘要的输入。

**验收方式**：A 机器登录 → 发一条消息 → 换 B 机器打开同一会话 → B 的上下文里不应出现 A 的环境块。

### 6.6 文本模板（只剩一块，约 90 token）

**环境事实块 —— 追加到最后一条用户消息尾部（T3），每轮注入**

```text
## 本机环境（自动注入，无需向用户重复询问）
系统: Windows 11 (10.0.22631) x64 · Shell: cmd.exe
可用运行时:
- python: 3.13.12 · Nova 私有 · C:/Users/x/AppData/Local/Nova/runtimes/python/versions/cpython-3.13.12-windows-x86_64-none/python.exe
- node: 22.22.2 · Electron 内置（仅脚本，无 npm）
- java: 无（本机不提供安装）
- git: 2.45.1 · 系统
以上为会话开始时的快照，不会自动更新；需要最新状态请直接运行命令确认
```

**四个刻意的取舍**：

1. **不含工作目录** —— `buildWorkingDirHeader()` 已把它放进 system，重复等于在同一份上下文里说两遍。
2. **不含任何规则性指令**（"用 cmd 语法""不要 pip install"之类）—— 只放事实。`系统: Windows 11 · Shell: cmd.exe` 本身就把该知道的说了。
3. **`java: 无（本机不提供安装）` 而不是 `java: 未安装`** —— 差别就是括号里那几个字。只写"未安装"，模型大概率会去试 `choco install`、`wsl --install`；带上"不提供安装"，它才知道这条路封死了。这是纯事实块里唯一必须夹带的约束。
4. **最后一行声明"快照不会自动更新"** —— 抄 Cursor 的：它的 git 状态块原话是「This is a snapshot in time, and will not update during the conversation」。不写这句，模型会拿过期快照当当前真相。

**硬约束**：≤ 7 行、≤ 120 token。不得出现时间戳、磁盘剩余、包列表顺序抖动。

### 6.7 环境变化时：追加，不重写

「启动时探一次」的问题：用户中途装了 Python，上下文还写着 missing。

**不重写旧块，只追加增量行**（旧块不动 → 前缀仍命中，只有尾部新增）：

```text
## 本机环境变更
python: 3.13.12 现已可用（上一条中的「未安装」作废）
```

触发点：安装/卸载成功后，客户端在**下一轮**的 `clientEnv` 末尾追加减量行即可——它本来就在末条消息尾部，追加不影响任何前缀。

这条也不是自创。Anthropic 在《Lessons from building Claude Code: Prompt caching is everything》里专门写了一节 **"Use messages for updates"**：提示词里的信息过期时，"更新提示词会造成 cache miss，可能对用户来说相当昂贵；考虑在下一轮通过消息把这些信息传进去。在 Claude Code 里，我们在下一条用户消息或工具结果里加一个 tag"。

同一篇文章还列了它们**亲手踩过的三个坑**，可以直接当反面清单用：
- 在静态系统提示里放了详细时间戳；
- 工具定义顺序非确定性打乱；
- 中途修改工具参数。

以及一条对我们的直接推论：**"永远不要中途增删工具"**——因为工具定义属于缓存前缀。这也是本方案不把环境做成工具的另一层理由（虽然它是常驻工具、不会中途增删，但少一个工具就少一份前缀体积）。


只有在「App 重启」或「运行时被外部改动」时才会整体重写，那时上下文本来就是新会话，没有缓存可废。

### 6.8 探测时机与超时

| 时机 | 动作 | 阻塞？ |
|---|---|---|
| 应用启动 | 异步探测一次写 `probe.json` | 否 |
| 发送消息前 | `probe.json` 缺失/过期则**最多等 300ms** | 是（有上限） |
| 探测超时 | 先发不带环境块的请求，下一轮补 | — |
| 命令因 `ENOENT` 失败 | 失效缓存并重探，下一轮带更正后的块 | 否 |
| 安装/卸载运行时 | 立即失效 + 生成变更行 | 否 |

探测必须**并发**并带 300ms 硬超时（串行 spawn 三个解释器查版本，冷盘上可能 > 1s）。超时宁可不带环境块，也不能卡住首条消息。

### 6.9 是否保留工具

**不保留。** 工具定义本身占 token、增加模型的选择成本；有了「变更追加」机制，刷新通道已经闭合。设置页需要查看环境时走内部 IPC `runtime:probe`，不经模型。

---

## 7. 安装流程（P1）

### 7.1 触发（2026-10-24 改版：不询问用户）

> 产品决策 **D9**：不做"装不装"的选择题。环境正常时完全不动作；缺了就在需要它的那一刻自己补上。

唯一触发点：`run_command` 因缺 Python 失败 → 主进程识别 → **后台自动安装 → 自动重试一次原命令**。

- 环境正常（系统已有 Python 或已装私有版）→ **完全不触发**，没有任何 UI、没有下载。
- 缺 Python → 后台装（约 21MB），期间只推一条进度提示（"正在下载 Python…"），装完自动重试，用户不需要做任何操作。
- 装失败 → 退回 §9.2 的可解释提示，不循环重试。

**三道保险**（写在 `fileHandlers.ts` 的 `shouldAutoProvisionPython`）：

1. 全进程生命周期**只尝试一次**，杜绝"装失败→重试→又装"的循环；
2. 只对 **python** 生效（java 明确不支持、node 用 Electron 内置）；
3. 只在探测确认"当前没有可用 Python"时才动手。

**代价与兜底**：这意味着未经显式同意就写盘 21MB。兜底是"只在真需要时"+"一次"+"装前查空间/装后冒烟"。
若日后要收回，只需在设置里加一个默认开启的开关，不涉及架构调整。

### 7.2 失败提示（不再有"选择"）

原设计的"二选一"弹窗已按 **D9 作废**——那个弹窗唯一的按钮就是"安装"，而自动补装已经把这件事做了。

现在失败路径只有一种：**自动补装也失败**（网络不通、磁盘满、包校验不过），此时把原因如实说清楚，并给一条可执行的下一步（§9.2 的 `hint`）。用户在这里没有"要不要装"的决策，只有"为什么没成、能怎么办"的信息。

### 7.3 安装步骤

```
1. 持锁（runtimes/.locks/python.lock）
2. 空间检查：需要 >= 500MB 空闲（解压后实测 67MB + 余量）
3. 下载：uv python install 3.13
   - UV_PYTHON_INSTALL_DIR = runtimes/python/versions
   - UV_PYTHON_INSTALL_MIRROR = https://dl.thenova.fun/runtimes/python-build-standalone
   - 失败 → 自动切备用镜像（最多 2 个）→ 再失败报 DOWNLOAD_FAILED
4. 校验：uv 自带 sha256；额外校验 `python.exe` 可执行且 `--version` 输出符合预期
5. 冒烟测试：python -c "import ssl,sqlite3; print('ok')"
6. 写 current 指针（原子写：写 current.tmp → rename）
7. 失效 probe 缓存
8. 释放锁
```

**已实测确认（2026-10-24，uv 0.13.5）**：

```
uv python install 3.13 请求的确切路径：
  <mirror>/20261021/cpython-3.13.17+20261021-x86_64-pc-windows-msvc-install_only_stripped.tar.gz

实测结果（本地 file:// 镜像）：
  下载 21.0 MiB → 安装 6.46 秒 → import ssl, sqlite3 正常
  解压后 67MB（版本目录旁的 `cpython-3.13-windows-x86_64-none` 是 JUNCTION，不额外占盘）

两个必须注意的点：
  1. 文件名是 install_only_**stripped**，不是 install_only（体积差一倍多）。镜像若放错包，
     uv 会报"找不到路径"，表现和网络失败很像，容易误判。
  2. uv 默认会往 ~/.local/bin 写 shim（python3.13.exe）。必须加 `--no-bin`，
     否则违背"不污染用户环境"的承诺。
```

#### 自定义配置（2026-10-24 追加）

「环境配置」页从"只读展示"扩展为可配置，支持两类自定义：

| 项 | 存什么 | 优先级 |
|---|---|---|
| 每个运行时的可执行文件 | exe 绝对路径（`runtime-prefs.json` 的 `overrides`） | **custom > system > managed > electron** |
| 私有运行时存储位置 | 根目录路径（`rootDir`） | 覆盖平台默认 `%LOCALAPPDATA%\Nova\runtimes` |

**优先级为什么让 custom 最高**：用户明确选了解释器，若仍被自动探测覆盖，设置页就会变成
"设了也不生效"——这比"没有这个设置"更伤。这算对 D2 的一次扩展：**显式选择优先于自动探测**。

**三个实现约束**（都对应一类真实故障）：

1. **只接受存在的文件**。存一个不存在的路径会让界面显示"已设置"、实际却回落到自动探测。
   主进程校验后静默丢弃非法值，渲染层再比对返回值，不一致时提示"这个路径不可用"——
   否则会弹"已保存"但状态没变。
2. **改路径后必须让三处缓存失效**：`invalidateRuntimesRoot()` / `invalidateProbe()` /
   `invalidateEnvBlock()`。少一个就出现"改了但行为没变"。
3. **改存储位置不会迁移已装内容**。旧的私有版会从界面上"消失"（因为只从新根读）。
   不做自动迁移（跨盘复制几十 MB 且可能失败），但这是用户需要知道的事实，不要当成 bug。

**数据落在哪**：`<userData>/runtime-prefs.json`，原子写（tmp → 删旧 → rename）。
刻意不塞进 `sandbox-permission.json`：那是权限域，改动要走主进程原生确认流程，
混在一起会让两套语义互相牵扯。

#### 镜像站（2026-10-24 已建成并验证）

```
镜像地址（客户端配置值）：UV_PYTHON_INSTALL_MIRROR=https://dl.thenova.fun/runtimes
目录布局：/var/www/nova-updates/runtimes/<tag>/<原始文件名>
当前已镜像：20261021 / cpython-3.13.17+20261021-x86_64-pc-windows-msvc-install_only_stripped.tar.gz
          （21,986,637 字节，sha256 56cde3b1…80f2，与官方 release 一致）
nginx：在 dl 站点新增 location /runtimes/（长缓存 + Range + gzip off）
      注意 dl 站原有 `location / { return 404; }` 会拦掉一切未显式放行的路径，
      所以这个 location 是**必需**的，不是优化。
```

**实测验证（同一台机器、同一个 uv 0.13.5）**：

| 环节 | 结果 |
|---|---|
| 服务器从 GitHub 取 | 慢，多次被中断（**不可用**） |
| 服务器从 `mirror.nju.edu.cn` 取 | **1.11 秒 / 19.7 MB/s** ← 镜像文件的来源渠道 |
| 客户端经 `https://dl.thenova.fun/runtimes` 装 | **6.58 秒装好，import ssl/sqlite3 正常** |
| `--no-bin` 效果 | `~/.local/bin` 无任何新增，`不污染`承诺成立 |

**运维要点**：

1. **补新版本的方式**：`uv` 升级会换 tag。补包时优先从南大镜像拉（`mirror.nju.edu.cn/github-release/astral-sh/python-build-standalone/<tag>/<file>`），不要从 GitHub 直拉——实测两者差 20 倍。
2. **必须校验 sha256**：官方 API 的 `digest` 字段可直接比对。上传后要再校一次，避免截断文件被当真（本次就踩到过一次 5.2MB 半截文件）。
3. 客户端侧 `UV_PYTHON_INSTALL_MIRROR` 由 `buildCommandEnv` 注入；**`--no-bin` 必须显式传**。

**原子性要求**：任何一步失败，**不留半成品**。要么 `versions/<ver>` 完整且 `current` 指向它，要么目录不存在。禁止出现"current 指向一个残缺目录"——那会让用户陷入"重装也修不好"的死循环。

### 7.4 取消与超时

必须接入现有取消链路（`cancelGenerationByConversation` 那套代际 + 进程树 kill），语义与 `run_command` 一致：用户点停止 → 杀 uv 进程树 → 清理残目录。

不要复用"命令超时"的默认值（几分钟）——下载可能更久。安装任务单独设 **15 分钟**上限，且**不随会话取消**（用户切走会话不该中断下载），只在用户显式点"取消安装"或关闭窗口时终止。

---

## 8. 安全与治理

### 8.1 下载物信任链

- 清单 `runtime-manifest.json` 由 **独立于自动更新** 的 Ed25519 密钥签名（复用 `sign-update.mjs` 的姿势，**不复用密钥**——两个信任域混用，一旦一个泄露两个全废）。
- 清单内容：`{ version, url, sha256, size, minNovaVersion, platform, arch }`。
- 客户端校验顺序：签名 → sha256 → size → 落盘。
- **只允许 https + host 白名单**（`dl.thenova.fun` 及备用域名）。不信任重定向到第三方域名。

### 8.2 目录权限

- 运行时目录只对自己可写（继承用户 profile 默认 ACL），**不要求管理员权限**。
- 永不写系统 PATH、永不写注册表（除必要的卸载项，本项目不需要）。
- 卸载 Nova 时随 userData 一并清理；设置页提供"清理运行时（释放 X MB）"独立入口。

### 8.3 审计与可见性

- 每次安装/卸载写本地日志（含版本、体积、耗时、来源 URL、校验结果），设置页可查看。
- 首次安装后，在会话里插一条**系统提示卡**（非模型消息）："已安装 Python 3.13 到 Nova 私有目录，不影响系统环境"。让用户知道发生了什么。

### 8.4 执行侧

- 私有解释器同样是"可执行任意代码"的入口 → 仍然走现有 `run_command` 审计与沙箱根限制，**不因为它是自己装的就放宽**。
- 不引入 WorkBuddy 那套 `brokered-bin`/`sitecustomize.py` 全局钩子（见 §11 风险 4）。

---

## 9. 明确不做

| 反模式 | 为什么不做 |
|---|---|
| **云端沙箱（E2B / 阿里云 FC Sandbox）** | **D8 决定不做。** 换来的是隐私边界不变、无跨境合规问题、无按秒计费、无上传下载链路；代价是 Java / Linux 类任务永久不支持（见 §9.1）。技术上是成熟方案，是**产品取舍**不是技术判断 |
| `winget install` / `choco` 静默装 | 需管理员、企业策略常拦、卸载不干净、版本不可控、用户不知情 |
| `pip install` 进用户系统 Python | 污染 + 版本冲突，将来所有"我电脑上跑不了"的锅都归 Nova |
| 依赖 Microsoft Store 的 `python.exe` 别名 | 0 字节 stub，一调弹商店；必须显式排除 |
| 随包常驻内置 Python + Node（WorkBuddy 路线） | 90MB 常驻，而 Nova 用户过半永远用不到 Python |
| Pyodide 当主力 | 无 native 扩展、无真实文件系统、无 socket；只适合纯计算/画图 |
| WebContainer | 跑不了 native 包；且是 StackBlitz 商业授权 |
| 从系统提示词（DB）下发环境信息 | 提示词在 DB，会变成"每台机器一份提示词"，不可维护；正确做法是装配层临时注入 |
| 把环境做成 `environment` 工具 | 多一次完整往返，且依赖模型"记得调"；常驻块能靠架构保证 |

### 9.1 不做的代价：支持边界要写进产品文案

砍掉云端兜底后，"某些任务永远做不到"变成一个**必须主动告知**的产品事实，否则用户会反复尝试、反复失败，然后认为产品坏。

| 情况 | 模型行为（写进环境块硬规则） | 用户看到 |
|---|---|---|
| 需要 Java / JVM | **不要尝试安装、不要尝试编译**，直接说明 | "这项任务需要 Java 运行环境，Nova 目前不支持在本机运行 Java 程序。可以把源码/配置发我，我帮你分析或改写" |
| 需要 Linux 专有工具 | **不要试图在 PowerShell 里模拟**，直接说明 | "这项任务需要 Linux 环境，Nova 目前不支持" |
| 需要 Docker | 同上 | 同上 |

### 9.2 缺运行时的即时提示（已实现）

环境块让模型"通常不会写错命令"，但它仍可能去试。所以另有一道兜底：`run_command` 失败时识别「命令找不到」，并附一句可执行建议。

实现落在独立纯函数 `src/main/runtimes/commandHint.ts`（不依赖 Electron，可直接单测）：

- **两道闸**：① 退出码非 0 且 stderr 命中方言（cmd 中文/英文、bash `command not found`、系统自带脚本宿主的 `无法将`/`CommandNotFoundException`）；② 命令里确实调用了已知运行时。
- 两道都过才提示——否则会误伤：`ModuleNotFoundError: No module named 'pandas'` 说明 Python 明明装好了，绝不能说"没装 Python"。
- 命中后在工具结果 JSON 里加 `hint` 字段：模型据此换方案；界面折叠行显示第一句（"已失败 · 本机没有可用的 Python…"），展开看完整建议。

**关键**：这些文案必须由**环境块里的规则**驱动，而不是由模型即兴发挥。模板中已包含 `java: 未安装` 一行，需再补一条硬规则（见 §15.4 弱点 3）——否则模型会去试 `apt`、试 `wsl`、试 `choco install jdk`，一路撞墙。


---

## 10. 分期落地

### P0 — 让"缺环境"变成可解释（约 3 天，含后端 0.5 天）

| # | 内容 | 文件 |
|---|---|---|
| 1 | `vendor/uv.exe` 入包（electron-builder `extraResources`） | `package.json` build 段 |
| 2 | 运行时目录布局 + `current` 指针 + 原子写 | 新增 `src/main/runtimes/layout.ts` |
| 3 | 探测 + 缓存 + 假阳性排除 + 300ms 硬超时 | 新增 `src/main/runtimes/probe.ts` |
| 4 | `buildCommandEnv()` 注入 PATH（幂等） | 新增 `src/main/runtimes/env.ts`；改 `fileHandlers.ts:1509` |
| 5 | 环境块生成（稳定化 + `envHash` + 字符串缓存） | 新增 `src/main/runtimes/envBlock.ts` |
| 6 | 上行通道：`SendMessageRequest.clientEnv` + 请求体透传 | `chatStore.ts`、`services/sse.ts`、`preload/index.ts` |
| 7 | 装配：`buildEnvHeader()` + transient 标记 + checkpoint 跳过 | `SendMessageRequest.java`、`UnifiedStreamService.java`、`ConversationCheckpointService.java` |
| 8 | 缺失时**只提示不下载**：弹窗 + 一键复制安装指引 | `renderer` 新增组件 |

**P0 验收**：

1. 干净 Win11（无 py/node/java）上，让 Agent 跑 `python -c "print(1)"` → **首条请求的 system 里已含环境块**（模型不需要调任何工具）→ 模型直接说"本机没有 Python"，并给出可执行的下一步，不出现 `'python' 不是内部或外部命令` 这类裸报错。
2. 同一会话连发 5 轮，网关日志的 `cacheHit` 仍 > 80%（验证环境块字节稳定）。
3. A 机器发消息后，B 机器打开同一会话，B 的上下文里**没有**环境块（验证 transient 剥离）。

### P1 — 自动供给（约 4-5 天）

| # | 内容 |
|---|---|
| 1 | 安装器：下载 / 校验 / 解压 / 冒烟 / 原子落指针 / 回滚 |
| 2 | 镜像 + 备用镜像回退 + 断点续传（uv 自带，确认参数） |
| 3 | 锁 + 并发复用 + 取消接入 |
| 4 | 二选一 UI + 进度 + 失败文案（按 §11 码表） |
| 5 | 设置 → 运行时面板：状态 / 路径 / 体积 / 重装 / 卸载 / 优先级切换 |
| 6 | 清单签名与客户端校验 |

**P1 验收**：同一台干净机器，点"安装"→ 有进度 → 成功 → **自动重试原命令**并成功。断网时给出 `DOWNLOAD_FAILED` 而非卡死；磁盘不足时给出 `DISK_FULL`。

#### P1 进展（2026-10-24）：安装器核心已实现并实测

已落地：

- `resources/vendor/uv.exe`（uv 0.13.5，31.9MB，sha256 `f45d1cb9…597b`）+ `build.extraResources` 打包配置。
- `src/main/runtimes/install.ts`：持锁 → 空间检查 → `uv python install 3.13 --no-bin` → 找真实版本目录（跳过 JUNCTION 别名）→ 冒烟测试（`import ssl,sqlite3`）→ 原子写 `current` → 失效探测缓存。失败删掉本次新建目录，不留半成品。
- IPC：`runtime:install` / `runtime:cancel-install` / `runtime:install-progress`（单向推送）；preload 暴露 `installPython` / `cancelPythonInstall` / `onRuntimeInstallProgress`。

**实测（本机，临时安装目录，不污染真实运行时）**：

```
耗时 11.14s（下载走 dl.thenova.fun/runtimes，21MB）
结果 ok=true, version=cpython-3.13.17-windows-x86_64-none
current 指针内容正确；冒烟输出 3.13.17 (main, Oct 21 2026)
目录里同时有 cpython-3.13-... 别名（JUNCTION）→ 已正确跳过，只认带补丁号的真目录
```

**两个实现细节值得记**：

1. **不要从 uv 输出里抽进度**。它的输出按 chunk 到达，一行常被切成 `+ cpython-3.13.` / `17-windows-x86_64` / `-none` 三段；进度条又是 TUI（`\r`+ANSI），管道里不可靠。所以进度只发固定相位文案，uv 输出仅用于失败原因。（实测踩到过，第一版 UI 文案碎成渣。）
2. **`current` 指针必须写到 `installDir` 的同级**，不能写死真实运行时目录——否则测试/自定义目录场景会把线上指针指到不存在的位置，表现为"明明装了却用不了"。为此把写指针抽成 `writeCurrentPointerAt(dir, ver)`。

**入口（2026-10-24 补齐）**：

- 按 **D9**，不再有"二选一弹窗"。缺 Python 时主进程在命令失败那一刻自动装 + 重试一次，渲染层只用 toast 报进度（`services/runtimeProgress.ts`，同相位去重）。
- 设置 →「环境配置」面板（`components/settings/RuntimeSettingsPanel.tsx`）**只做状态可见**：OS/Shell、四个运行时的版本·来源·路径·备注、存储位置与「打开目录」。
- 面板上唯一的动作是「重新检测」和「准备内置版 / 修复」（后者用于 python 非 managed 或 broken 时主动修复），不放"要不要装"的选择。
- `runtime:probe` 支持 `force` 参数：否则刚装完点「重新检测」会读到 5 分钟内的旧快照。

**运行时状态放 store（`stores/runtimeStore.ts`），不放组件局部 state**。第一版用局部 state 踩到两个现象：

1. **关掉设置再打开就没有状态**——面板重新挂载时从零探测，中间一段空档；
2. **安装中关掉面板就丢了进行态**——`installing`/`progress` 随组件销毁，再打开看不出"它还在装"。

现在探测结果与进度都在 store：重开即见、关面板不丢。另外 `phase==='done'` 时会 `refresh(true)`，
所以**聊天里触发的自动补装**装完后，设置页也不会显示旧快照（"装了却不显示"的根因就是这个 5 分钟缓存）。

### P2 — 覆盖剩余场景（按需）

| # | 内容 | 触发条件 |
|---|---|---|
| 1 | Node 完整版（npm/npx）按需安装 | 用户任务明确要求 `npm install` |
| 2 | JRE 按需下载（Temurin 17，jlink 裁剪版约 50MB） | Java 需求出现频率 > 1% 再投入 |
| 3 | 企业离线包（运维预置到 `runtimes/`，客户端只读） | 有企业客户提出 |

> 原第 3 项「L2 云端沙箱」已按 **D8 删除**，不进任何阶段。


---

## 11. 失败码表（用户可见文案的唯一来源）

| code | 触发 | 用户看到 | 模型看到 |
|---|---|---|---|
| `RUNTIME_MISSING` | 探测不到 | 二选一面板（§7.2） | "Python 未安装，请告知用户" |
| `RUNTIME_BROKEN` | 探测到但 `--version` 失败 | "运行时异常，建议重装" | 同上，禁止重试 |
| `DOWNLOAD_FAILED` | 所有镜像失败 | "下载失败，检查网络" | 停止重试 |
| `NETWORK_BLOCKED` | 全部 https 请求超时且 DNS 失败 | "当前网络无法访问下载服务" | **不要重试、不要建议安装**，改用 L0 方案或说明做不到 |
| `DISK_FULL` | 可用空间 < 500MB | "磁盘空间不足，需要 500MB" | 停止 |
| `SIGNATURE_INVALID` | 清单/包校验失败 | "安装包校验失败，已阻止安装" | 停止，建议反馈 |
| `UV_NOT_FOUND` | 包内 uv 缺失 | "安装组件缺失，请重新安装 Nova" | 停止 |

**原则**：同一 code 只在一处产生文案（主进程），渲染层只负责展示。避免中英文两处维护、逐渐不一致。

---

## 12. 风险与未决

1. **uv 的 Python 下载源默认是 GitHub**（python-build-standalone releases）。国内网络下**必须**镜像，否则 P1 无法上线 → **P1 的前置条件是把镜像站建好**，不是代码写完就算。
2. **企业/校园网出口限制**：只放行白名单域名时，下载会失败。→ 离线包（P2）是唯一解，需提前告知销售侧。
3. **私有运行时 vs 用户系统运行时不一致**：同一段代码在两台机器结果不同。→ 用 §5.2 的优先级开关 + 环境块里写明真实路径与来源来缓解，但不能消除。
4. **不要引入 WorkBuddy 式全局 Python 钩子**：它用 `PYTHONPATH` + `sitecustomize.py`（55KB）拦截 `os.remove`/`shutil.rmtree` 改成回收站。效果很好，但代价是**用户项目里所有 Python 进程都被 Nova 改写行为**——一旦出问题极难排查，且与"只用系统环境"模式直接冲突。Nova 侧的安全删除已经在文件工具层做了，不需要下沉到解释器。
5. **磁盘占用会累积**：装 3 个 Python 版本 = 360MB。→ 需要"清理旧版本（保留当前 + 1 个）"策略，P1 实现。
6. **环境块的字节稳定性是隐性回归点**。任何人日后往模板里加一行"当前时间"或"磁盘剩余"，都会让 cacheHit 从 >90% 掉到 0，但功能测试完全测不出来（只是变慢）。→ 必须在 §13 加一条缓存命中回归测试，并在 `envBlock.ts` 顶部写明这个约束。
7. **transient 剥离要覆盖所有出口**。checkpoint 保存、delta 序列化、记忆抽取、上下文压缩四个地方都要跳过环境块；漏一个就会在某个冷门路径上串味或把环境写进长期记忆。→ 建议在 `LlmMessage` 上加显式 `transient` 字段，靠"默认 false + 新增出口时统一过滤"而不是靠字符串匹配。
8. **子代理别忘**。主代理注入了、子代理没注入，子代理写的命令照样失败，而且失败信息更难定位。→ 两个装配出口都要接，测试用例要覆盖一次子代理任务。


---

## 13. 测试清单

必须覆盖的非功能场景（每条都是一个曾经踩过的坑）：

- [ ] 干净 Win11：无 python / node / java
- [ ] 有 Store 别名的机器（`WindowsApps\python.exe` 存在且 0 字节）
- [ ] 工作目录含中文、空格、超长路径
- [ ] 无网络 / 网络时通时断（下载到一半断）
- [ ] 磁盘剩余 < 500MB
- [ ] 两个会话**同时**触发安装（锁与复用）
- [ ] 下载中点"停止"（进程树是否杀干净、残目录是否清理）
- [ ] 安装完成后立即执行命令（probe 缓存是否已失效）
- [ ] App 升级后运行时是否保留、`current` 是否仍有效
- [ ] 手动删掉 `versions/<ver>` 后（`current` 悬空）能否自愈
- [ ] PATH 注入 10 次后是否仍然只有一份前缀（幂等性）
- [ ] 父进程带 `PYTHONPATH` 启动时，子命令里 `PYTHONPATH` 已被剥离
- [ ] 有 0 字节 `WindowsApps\python.exe` 时不误报（已在真机验证：探测 84ms、无误报）
- [ ] **缓存回归**：同一会话连发 5 轮，`cacheHit` 不得低于 80%（环境块字节稳定）
- [ ] **缓存回归**：环境块生成两次，字符串**完全相等**（`===` 比较，非语义相等）
- [ ] **transient 隔离**：A 机发消息 → B 机开同一会话，B 看不到 A 的环境块
- [ ] **transient 隔离**：环境块不出现在长期记忆（`memory` 表）与压缩摘要里
- [ ] **子代理**：触发一次子代理任务，其 system 里同样含环境块
- [ ] **降级**：探测超时（人为 sleep 500ms）时，首条消息仍能正常发出，只是不带环境块

---

## 14. 决策定稿（2026-10-24）

以下九条**已定，不再讨论**。要改必须给出反证数据（例如线上 cacheHit 或真实故障），不接受"感觉更好"。

| # | 决策 | 理由（一句话） | 被放弃的方案 |
|---|---|---|---|
| **D1** | **只注入事实**：环境事实追加到最后一条用户消息尾部；不注入任何规则性指令（原「整块放 system」「拆两块」均已被 §15.6 / §6.6 修正） | 环境是变量，放尾部才不毁历史缓存；system 保持字节静止，跨会话跨目录共享前缀 | 整块放 system；拆规则块+事实块两块；整块挪到首条 user 消息 |
| **D2** | 默认**系统优先、缺失回退私有** | 覆盖用户自己精心配置的环境是最坏失败：结果不一致会让模型去"修"用户的代码 | 私有优先（降级为设置项） |
| **D3** | **不做** `environment` 工具 | 省一次往返；工具定义属于缓存前缀，多一个就多一份体积，且官方明确"不要中途增删工具" | 工具 + 常驻块双通道 |
| **D4** | P0 只做"可解释"，**不做下载** | 下载的前置是镜像站；P0 的价值不依赖任何外部资源，可立即交付 | P0 就做自动安装（一上线必卡在镜像） |
| **D5** | Node 只用 Electron 内置跑脚本，**不装 npm** | 桌面端 npm 包大多要编译 + 联网，收益低、坑多；模型只要知道"没有 npm"就不会乱试 | 随包/按需装 Node 完整版（留 P2，需真实需求触发） |
| **D6** | **只用 uv**，不引入 pyenv/conda/nvm | 一个概念同时解决解释器 + 依赖 + 镜像；多一个就是多一套要维护的版本语义 | 多工具并存 |
| **D7** | ~~transient 的过滤点定在 `buildAppendDelta()` 的 `curDynamic` 与 `applyDelta()`~~ → **已被 §15 修正 B 取代：注入点下沉到网关调用前，transient 标记与四处过滤全部作废** | dynamic 段会被整段写进 delta JSON，原方案要防的就是这个；但更彻底的办法是让它根本不进上下文 | 在 messages 数组各处撒 `if` |
| **D8** | **不做云端沙箱**（E2B / 阿里云 FC Sandbox 全部不做） | 换来隐私边界不变、无跨境合规、无按秒计费；代价是 Java / Linux 类任务永久不支持，靠文案划边界（§9.1） | 云端兜底、hybrid 分流、只对"不可信代码"开云端 |
| **D9** | **不询问用户装不装**：缺 Python 时按需自动装 + 自动重试一次；环境正常完全不动作 | 把"要不要装"交给用户等于每次都要打断一次；而环境正常时本来就不该有任何动作 | 二选一弹窗、启动预装（预装会让所有人白下 21MB） |

> D7 说明：`chatStartIndex()` 是按 role 切分的，环境块是 `system`，因此它一定落在 dynamic 段里，而 dynamic 段会被 `delta.put("dynamic", curDynamic)` 整段序列化。**只加 transient 标记不写过滤，等于没做。**

### 14.1 接口定稿（P0 按此写，不再调整）

```ts
// src/main/runtimes/layout.ts
export type RuntimeName = 'python' | 'node' | 'jre' | 'git'
export function runtimesRoot(): string                                    // %LOCALAPPDATA%\Nova\runtimes
export function versionsDir(name: RuntimeName): string
export function currentVersion(name: RuntimeName): string | null          // 读 current 文本
export function setCurrentVersion(name: RuntimeName, ver: string): void   // 原子：写 .tmp → rename
export function withInstallLock<T>(name: RuntimeName, fn: () => Promise<T>): Promise<T>
```

```ts
// src/main/runtimes/probe.ts
export type RuntimeStatus = 'system' | 'managed' | 'electron' | 'missing' | 'broken'
export interface RuntimeInfo {
  status: RuntimeStatus
  version: string | null
  path: string | null
  source: 'system' | 'nova' | 'electron' | null
  note?: string
}
export interface ProbeResult {
  os: { platform: string; release: string; arch: string }
  shell: { default: string; powershell: string | null }
  runtimes: Record<'python' | 'node' | 'java' | 'git', RuntimeInfo>
  probedAt: number
}
export function probeAll(timeoutMs?: number): Promise<ProbeResult>  // 并发，300ms 硬超时
export function getCachedProbe(): ProbeResult | null
export function invalidateProbe(): void
```

```ts
// src/main/runtimes/env.ts
export function buildCommandEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv
// 幂等：先剥旧前缀再拼；注入 UV_PYTHON_INSTALL_DIR / UV_CACHE_DIR /
//        UV_PYTHON_INSTALL_MIRROR / UV_DEFAULT_INDEX；保留 PYTHONIOENCODING；不设 PYTHONPATH
```

```ts
// src/main/runtimes/envBlock.ts
export function renderEnvBlock(p: ProbeResult): string   // 字节确定，禁止时间戳/磁盘/包顺序抖动
export function envBlockHash(text: string): string       // sha256 前 16 位
export function getEnvBlock(): { text: string; hash: string } | null  // hash 不变则复用原串
```

```java
// SendMessageRequest.java —— 唯一新增字段
@Size(max = 2000, message = "clientEnv 过长")
private String clientEnv;

// UnifiedStreamService.java —— 与 buildWorkingDirHeader 同款
private static final String DYNAMIC_BOUNDARY = "## 本机环境";   // 显式常量，别用下标隐式表达
private String buildEnvHeader(String clientEnv) { ... }

// LlmMessage.java
@JsonIgnore private boolean transientMessage;   // 不参与序列化 → 不会被写进 delta
```

### 14.2 实施顺序（一次接线，不分批塞半成品）

四个客户端模块之间是强耦合（`env` 依赖 `layout`，`envBlock` 依赖 `probe`），单独提交任何一个都是死代码；而 `env.ts` 一接进 `execWithTimeout` 就改变了所有命令的环境，必须**当次验证**。

因此第一个 commit 一次包含：`layout + probe + env + envBlock + fileHandlers 接线`，然后立刻在干净环境跑一遍 §13 的前 5 条（无 python / Store 别名 / 中文路径 / PATH 幂等 / 命令仍正常）。第二个 commit 单独做后端 `clientEnv` + `buildEnvHeader` + D7 过滤，前端请求体同时透传。

**先客户端后后端**，因为客户端的探测与注入可以独立验证；后端改动依赖前端已经能发出 `clientEnv`，顺序反了会为了"能编译"而写假数据。

---

## 15. 自我评估（含三处修正）

> 写完 §14 后再对着代码核了一遍，发现**我自己定的两个实现细节是错的**。这一节覆盖前面冲突的说法。

### 15.1 修正 A：探测不要 spawn 进程，改纯文件系统（作废 §6.8 的 300ms 超时）

原方案要 spawn `python --version` / `node -v` / `java -version`，为此设计了并发 + 300ms 硬超时 + 超时降级。**这是把简单问题做复杂了，而且会在最需要环境块的时刻失效**——全新安装的用户第一次问"帮我分析这个 Excel"时，冷盘 + Defender 扫描下三个进程起完很容易超过 300ms，环境块恰好缺席。

实际上**根本不需要执行**：

| 运行时 | 版本从哪来 | 是否需要 spawn |
|---|---|---|
| Nova 私有 Python | 目录名即版本（`cpython-3.13.12-windows-x86_64-none`） | 否 |
| Nova 私有 Node | `node/current` 文本 + `package.json` 里的 node 版本 | 否 |
| Electron Node | `process.versions.node` | 否 |
| 系统 Python | 注册表 `...\Python\PythonCore\<ver>\InstallPath`，键名即版本 | 否 |
| 系统 Java | `JAVA_HOME/release` 文件里的 `JAVA_VERSION="17.0.9"` | 否 |
| 系统 git | `git.exe` 存在性即可，版本可报 `unknown` | 否 |

**结论：`probeAll()` 同步实现，纯 fs + 注册表读，预计 5–15ms，不需要超时、不需要异步、不需要降级分支。** 省掉的不只是代码，还有一整类"探测超时导致首条消息缺环境块"的偶发问题。

代价：系统 Python 的 patch 版本可能读不准（注册表只有 minor）。可以接受——环境块写 `3.12.x（系统）` 就够模型判断了。

### 15.2 修正 B：注入点下沉到网关调用前（作废 D7 的 transient 方案）

原方案（D7）是在上下文装配时插入一条带 `transient` 标记的 system 消息，然后在 checkpoint / delta / 记忆抽取 / 压缩四处过滤。

刚才核代码发现两件事：

1. `UnifiedStreamService:317` 的 `checkpointService.saveCheckpoint(...)` 用的是 `buildLlmRequest(...)` 的**返回值**（`:315`）——也就是说 checkpoint 采集的就是装配结果。**任何在 `buildLlmRequest` 内部注入的内容都必然被持久化**，加标记只是给过滤增加工作量。
2. 这类"标记 + 到处过滤"的设计注定漏。将来任何人新增一条序列化路径，都不会记得过滤它。

**改法：环境块不进入上下文装配，而是在请求发往网关之前、对消息列表做一次拷贝后前置。**

```
buildLlmRequest (装配)         → 不含环境块 → saveCheckpoint 存的是干净上下文
   ↓
LlmService / LlmGatewayClient  → 拷贝 messages，前置环境块 → 上游
```

**约束（必须遵守）**：注入点必须在所有 `saveCheckpoint` 调用的**下游**，且要有幂等保护（`LlmGatewayClient` 内部有重试，重复注入会出现两个环境块）。最稳的写法是：只在 `LlmService` 调网关的那一层做一次 `prepend`，用 `messages.get(0).startsWith("## 本机环境")` 短路。

**收益**：不需要 `LlmMessage.transientMessage` 字段、不需要改 `ConversationCheckpointService`、不需要在压缩/记忆抽取里加判断。后端改动从"3 个文件 + 4 处过滤"降到"2 个文件 + 1 处前置"。**跨设备串味问题从"要靠纪律避免"变成"结构上不可能发生"。**

### 15.3 修正 C：P0 工时是我算乐观了

原估 3 天。按真机验证要求（Store 别名、中文路径、PATH 幂等、取消链路）重估 **4–5 天**。修正 A 能省回约 0.5 天，净增 1 天左右。

### 15.4 仍然存在的三个弱点（不影响开工，但要记账）

1. **D2「系统优先」会造成同文档不同结果。** 两个用户协作同一个表格，一个用系统 3.9、一个用私有 3.13，行为差异会变成支持工单。缓解：环境块里写明来源与版本（已做），但**不能消除**。这是个产品取舍，不是技术缺陷。
2. **"禁止 pip install 到系统 Python"只写在文档里，代码不拦。** 模型看到 import 报错，很可能顺手 `pip install`。建议 P0 加一条软拦截：`run_command` 命中 `pip install` 且目标是系统解释器时，返回提示而不是执行。成本很低，能防住最脏的一种污染。
3. **D5「模型知道没 npm 就不会乱试」偏乐观。** 模板里那句 `node: ... 无 npm/npx` 是 note，不是规则。应改成硬规则一行：`- 不要执行 npm / npx / yarn，本机没有；需要依赖时改用纯 JS 或告知用户`。

### 15.6 修正 D：环境块拆成两块，位置分别在头尾（修正 D1 与 §6.2）

用户提了一个关键问题：「环境块可以不位于 system 最前面吗？」

**可以，而且比原方案更好。但「不放在最前面」有两种做法，效果差一个数量级，必须先讲清缓存的失效边界。**

#### 失效边界：第一处字节差异之后，全部重算

前缀缓存是按**最长公共前缀**匹配的。差异出现在第 N 个字节，则 N 之后的所有内容都要重算——包括对话历史。

| 放法 | 环境数值变化时，需要重算什么 | 结论 |
|---|---|---|
| system **最前面** | 规则正文 + 环境 + 全部历史 | 全废（最差） |
| system **末尾**（原 §6.2 的设计） | 环境 + 全部历史 | **历史照样废**——这是原方案的认知盲点 |
| 对话历史**之后**（最后一条用户消息尾部） | 只有环境 + 本轮新消息 | **历史完整命中（最优）** |

关键结论：**只要环境块排在对话历史之前，它一变，历史缓存就得重算。** 「移到 system 末尾」只保护了它前面那一小段规则，保护不了历史。我原来那句「低频事件付一次冷启动」是对的，但当时没意识到代价是**整段历史**，不是 150 token。

同理，环境块里含「工作目录」，导致**换一个工作目录就是一个新的 system 前缀**，跨会话/跨目录的缓存共享直接归零。

#### 更好的切法：按「这是规则还是事实」拆，而不是整块搬

环境块里其实混了两种东西：

| 内容 | 性质 | 变化频率 | 正确位置 |
|---|---|---|---|
| 「不要 pip install 到全局」「不要 npm/npx」「不要尝试装 JDK」 | **规则**（指令） | **永不变** | **T1 静态段**，和系统提示正文同层 |
| OS / shell / 工作目录 / 各运行时版本与路径 | **事实**（快照） | 每会话、换目录就变 | **T3 尾部** |

这么拆之后：

- **规则部分进 T1** → 所有会话、所有工作目录共享同一份前缀，缓存命中率最大化。同时享受 system 的**高权重**（这正是 D1 当初选 system 的理由，规则才需要权重）。
- **事实部分进 T3** → 变化不影响历史复用，且它是纯事实，权重低一点无所谓——Anthropic 官方说的"user 消息里指令权重略低"针对的正是指令，**不适用于事实**。

**这就是原方案的最优解，也是 D1 的正确形态：不是"整块放 system"，而是"规则放 system、事实放尾部"。** D1 的结论方向对（规则要高权重），落点错了（把事实也塞进了 system）。

#### 实现要点

事实块追加在**最后一条用户消息的内容尾部**，只在**网关层的消息拷贝**上做，不写库、不进 UI、不进 checkpoint（与修正 B 的注入点一致）：

```
LlmService 调网关前：
  copy = messages.clone()
  末条 user.content = [...(原 content 分块), { type:'text', text: 事实块 }]
```

- **不能用 `role: system` 插在中间**：Anthropic 的 messages 里不允许 system 角色，会直接报错。
- **幂等保护**：`LlmGatewayClient` 内部有重试，要按内容标记短路，否则重试会叠两遍。
- 事实块要极短（≤ 6 行），因为它每轮都随新消息重算，不进缓存。

#### 收益与代价

- 收益：换工作目录不再让缓存全冷；环境变化不再连累历史；规则部分全局共享。
- 代价：多一次字符串拼接（可忽略）；事实块每轮重算（约 100 token，本来也在新消息里）。
- **会话内的差别其实不大**（同一个会话只是多轮时环境不变）。真正赢在**跨会话/跨目录**——而这恰好是 Nova 的典型用法：用户每次开新会话问一个新文件。

**最终定论（两次收敛后的终态）**：

1. **不再有「规则块」**，那一段整段删除，不进入上下文。
2. **只注入事实**（OS / Shell / 运行时清单）→ 最后一条用户消息尾部，网关层拷贝注入，不入库。
3. **系统提示词保持字节静止**——规则正文 + 工作目录 + 工具定义全部不变，这是缓存命中的根基。

§6.2 的三层表与 §6.6 的模板按此收敛，本节优先于它们。

### 15.5 战略缺口（已由 D8 关闭，但留下一个新问题）

我原本提出的缺口是：**方案没有定义"本地执行"与"云端执行"的边界**，并建议先埋点再决定。

**用户已决定：不做云端（D8）。** 边界问题因此被关闭——所有执行都在本地。这个决定带来的后果要写清楚：

**好的部分**：隐私边界不变（数据不出机器）、无跨境合规、无按秒计费、无上传下载链路、无"云沙箱里跑挂了但本机没问题"这种双环境排查成本。对 Nova 这种"处理你自己的文件"的定位，这是自洽的选择。

**必须承担的代价**：有三类任务永久做不到——Java/JVM、Linux 专有工具、Docker。这不是"暂时不做"，是**产品能力边界**，必须靠文案主动划线（§9.1），否则用户会反复撞墙后认定产品坏了。

**因此埋点的用途变了**（仍然建议做，理由不同）：

原来是用它决定"P1 vs 云端"。现在云端出局，它用来决定 **L1 要不要做深**：

| 两周数据 | 结论 |
|---|---|
| `RUNTIME_MISSING` 命中 < 3% | 用户主要在让 Nova 处理文件、写东西，不跑代码。**P0 的"可解释引导"就够，P1 下载管线可以无限期推迟**——让愿意的人自己装 Python 即可 |
| 3% – 10% | 按原计划做 P1 |
| > 10% | P1 是刚需，且应立刻评估 P2 的 JRE 下载，因为 Java 类任务变成了"只能失败" |

也就是说：**D8 让 P1 从"必做"变成"待验证"**。这反而是好事——省下来的 4–5 天可以先去修真正高频的问题。

剩下一个未回答的问题：**"Java 任务永久不支持"能不能接受**。这取决于你的用户里有多少人在拿 Nova 跑 Java 项目。如果完全面向非技术用户，答案是能接受；如果面向学生/开发者，这个边界会在评价里被反复提。建议把这个写进产品定位文档，而不是留在这里。


---

## 附录 A：调研来源

| 结论 | 来源 |
|---|---|
| python-build-standalone 是 uv/mise/Rye/Bazel 共同产物，install-only 归档 30–60MB | astral-sh/python-build-standalone、pydevtools handbook |
| `uv python install` 落到 `%APPDATA%\uv\python`，可被 `UV_PYTHON_INSTALL_DIR` 覆盖 | uv 官方文档 |
| Claude Code 原生安装包自带运行时、**不需要** Node.js | Claude Code 官方安装文档 |
| VS Code Python 扩展明确要求用户自装解释器 | code.visualstudio.com/docs/languages/python |
| Trae 官方 FAQ 要求用户自行安装 Node ≥18、uvx（Python 3.8+）、Docker | forum.trae.cn 官方 FAQ |
| jlink 裁剪后运行时约 48MB（对比完整 JDK 320MB） | 实测案例（JDK 22 + jlink，`--compress 2 --strip-debug`） |
| ~~E2B 用 Firecracker 微虚机，快照启动 ~125ms；阿里云 FC Sandbox 兼容 E2B 协议~~ **（调研过，D8 决定不采用）** | e2b.dev、阿里云函数计算文档 |
| Pyodide 仅支持纯 Python + 预编译 WASM wheel，无真实文件系统/socket | Pyodide 文档、Microsoft Python 博客 |
| WebContainer 无法运行 native addon（Node 以 `--no-addons` 启动） | bolt.new 相关技术分析 |
| WorkBuddy 内置 CPython 3.13.14（53MB）+ node.zip（37MB）+ PortableGit，`binaries/<name>/versions/<ver>` + `current` 指针 + `.locks`，PATH 经 `BASH_ENV` 注入子进程 | 本机安装目录实测（`D:\Wrokbuddy\WorkBuddy\resources\vendor`、`~/.workbuddy/binaries`） |
| 环境信息分层注入 + 「用消息传递更新，不要改提示词」 | Anthropic《Lessons from building Claude Code: Prompt caching is everything》 |
| `excludeDynamicSections`：把每会话上下文从 system 挪到首条 user 消息以共享缓存 | Claude Code Agent SDK 文档《Modifying system prompts》 |
| Cursor 的 `OS Version/Shell/Workspace` 块 + git 快照「不会自动更新」声明 | Cursor 系统提示抓包分析（gist / byteatatime.dev） |
| Cline 的 `<environment_details>` 追加在用户消息之后 | Cline 系统提示解析（aicoding.club）、cline.bot 官方博客 |

---

## 附录 B：主流产品怎么注入环境（六个实现对照）

> 这一节回答「这个需求网上有没有成熟方案」。有，而且是四家主流 Agent 产品的共同做法：**按变化频率分层，稳定内容靠前、易变内容靠后、过期信息走消息追加**。

### B.1 六家对照

| 产品 | 放什么 | 放哪 | 关键取舍 |
|---|---|---|---|
| **Claude Code** | 工作目录、是否 git 仓库、Platform、Shell、OS Version、自动记忆路径 | system prompt 内的 `# Environment` 块（源码 `computeSimpleEnvInfo`） | 默认放 system；**提供 `excludeDynamicSections: true` 把它整体挪到首条 user 消息**，换取跨会话/跨机器共享同一份缓存前缀 |
| **Cursor** | `OS Version` / `Shell` / `Workspace Path` / `Is directory a git repo` / `Today's date`；另有一块 git 状态快照 | 两块独立的 XML 标签块，会话开始时注入一次 | 快照块显式写明「This is a snapshot in time, and will not update during the conversation」，防止模型当当前真相用 |
| **Cline** | 递归文件列表、当前工作目录、活动终端、系统信息、当前时间 | **不在 system，而是追加在每条用户消息之后** 的 `<environment_details>` | 全是易变内容，所以放最尾；提示里强调「This information is not written by the user themselves」 |
| **Trae** | 无（依赖 IDE 自身上下文） | — | 环境依赖交给用户自装，不做注入 |
| **WorkBuddy** | 运行时可执行路径（经 `BASH_ENV` 注入子进程 PATH） | 不进上下文，走执行环境 | 只保证"能跑"，不保证"模型知道" |
| **Nova（本方案）** | OS / shell / 工作目录 / 各运行时版本·来源·路径 | system 静态正文之后的 dynamic 段（T2），变更走 T3 追加 | 见 §6.2 三层表 |

### B.2 Anthropic 官方给的两条硬规则

来源：《Lessons from building Claude Code: Prompt caching is everything》（claude.com/blog）+ Prompt caching 官方文档（platform.claude.com）。

1. **`static content first, dynamic content last`**。官方给的分层原话：
   ```
   Static system prompt & Tools   (globally cached)
   CLAUDE.md                       (cached within a project)
   Session context                 (cached within a session)
   Conversation messages
   ```
   → 环境块正是 **Session context** 这一层。把「规则 + 工具定义」放它前面，这段最长前缀才能跨会话共享。

2. **`Use messages for updates`**。信息过期时**不要改提示词**：
   > "It may be tempting to update the prompt, but that would result in a cache miss and could end up being quite expensive for the user. Consider if you can pass in this information via messages in the agent's next turn instead. In Claude Code, we add a tag in the next user message or tool result with the updated information."

   官方自陈踩过的三个坑：静态系统提示里放详细时间戳、工具定义顺序非确定性打乱、中途改工具参数。

3. **`excludeDynamicSections` 的启示**。Anthropic 把这个开关的取舍写得很直白：
   > 挪到 user 消息后，「Instructions in the user message carry marginally less weight than the same text in the system prompt」。

   → 这给了 Nova 一个**演进选项**：如果将来发现同一账号多台机器/多个项目频繁切换导致缓存不共享，可以把环境块从 system 挪到首条 user 消息，代价是模型对它的遵从度略降。**P0 先按 system 段做**（遵从度更重要），留这个开关。

### B.3 从这四家抄到的具体细节

| 细节 | 抄自 | 用在哪 |
|---|---|---|
| 用固定标题（`# Environment` / `<user_info>`）把环境块"框住" | Claude Code、Cursor | 模板首行 `## 本机环境`，便于模型识别边界、也便于我们按标题剥离 transient |
| 快照必须声明"不会自动更新" | Cursor | 模板最后一行 |
| 易变信息追加到用户消息尾部，不改前缀 | Cline、Claude Code | §6.7 环境变更追加 |
| 会话内不变的 section 要"算一次就缓存" | Claude Code（`systemPromptSection` 缓存工厂结果） | 客户端 `envHash` 不变则复用字符串 |
| 需要重算的内容要显式标 `DANGEROUS_uncached`，因为会破缓存 | Claude Code | `envBlock.ts` 顶部注释 + 单测锁死 |

Claude Code 源码里还有一个值得借鉴的抽象：**`SYSTEM_PROMPT_DYNAMIC_BOUNDARY`**——在系统提示里画一条"动态边界"，边界之前的内容参与全局缓存，之后的每个条件分支都会让前缀哈希变体翻倍（他们注释里写"2^N variants"）。Nova 的等价物就是「dynamic 段起点」，建议在装配代码里也显式写成常量，而不是靠数组下标隐式表达。

