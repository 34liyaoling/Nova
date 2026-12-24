# Nova

> 运行在 Windows 桌面上的 AI 智能体：能对话、能读写代码、能执行命令、能记住你交代过的事。

Nova 是一个基于 Electron 的本地优先 AI 智能体客户端。它把大模型对话与本地文件、终端、Git、插件能力接在一起：你可以让它读项目、改代码、跑命令，并在每一步留下可审批、可追溯、可回退的痕迹。

- 官网与下载：<https://www.thenova.fun>
- 当前版本：`1.0.19`（Windows x64 · NSIS 安装包）
- 形态：桌面客户端（本仓库）＋自托管服务端（Spring Boot）＋模型网关，客户端通过 HTTPS / SSE 连接自有后端

## 功能

- **对话与任务执行**：流式回答、思考过程折叠、工具调用卡片（命令执行 / 文件读写 / 项目记忆 / 子代理）、图片与附件输入、历史会话与回退
- **本地工具与权限**：文件读写、命令执行、Git 工作区快照（可回退，删除走回收站）；按动作粒度的审批（文件规则、命令规则、路径守卫）；「完全访问 / 审批」两种权限模式
- **上下文工程**：长对话自动压缩，压缩锚点固定以保住前缀缓存；超长工具结果按需裁剪、原文落库可回读；按模型配置上下文预算与采样参数
- **记忆系统**：云端记忆，可开关的自动记忆与会话注入
- **插件与 MCP**：技能与 MCP 服务目录、一键安装/卸载；安装包校验清单指纹与 sha256，仅允许 HTTPS 与白名单域名
- **账户与计费**：登录 / 注册 / 找回密码，钱包余额与资金流水，任务级用量与费用明细
- **软件更新**：Ed25519 签名的更新清单与更新策略，客户端验签失败即拒绝（fail-closed）；支持可选更新与强制更新

## 技术栈

| 层 | 选型 |
| --- | --- |
| 桌面壳 | Electron 44 · electron-builder 25（NSIS · win-x64） |
| 构建 | electron-vite 2 · Vite 5 · TypeScript 5.6 |
| 界面 | React 18 · Tailwind CSS 3 · zustand · lucide-react · react-markdown / highlight.js |
| 通信 | REST + SSE（Bearer token） |
| 更新 | electron-updater 6 · 自托管静态更新源 |
| 测试 | Node.js 内置 `node:test`（主进程与沙箱逻辑为主） |

## 目录结构

```text
src/
  main/        # Electron 主进程：窗口、更新器、令牌安全存储、工具调用与沙箱
    tools/     # 命令执行、文件读写、审批
    sandbox/   # 权限策略、规则扫描、路径守卫、文件规则
    mcp/       # MCP 客户端、配置合并、路径保护、限流
    plugins/   # 插件/技能安装、校验、原子替换
    git/       # 工作区快照与回退
    updater.ts # 自动更新
  preload/     # contextBridge 暴露的 IPC 接口
  renderer/    # React 界面（对话、任务、市场、钱包、设置）
  shared/      # 主进程与渲染层共享的类型、工具契约
scripts/       # 发版、签名、校验与构建辅助脚本
deploy/        # 更新源与站点 nginx 参考配置
tests/         # node:test 单元测试与端到端测试
docs/          # 设计与运维文档
```

## 快速开始

前置：Node.js 22 及以上，以及一个可访问的 Nova 后端（默认 `http://localhost:8080`，对话流式能力由后端提供；后端与网关为独立仓库，暂未公开）。

```bash
npm install
npm run dev
```

如需在开发态指向其他后端，在项目根目录新建 `.env`：

```bash
VITE_BACKEND_URL=http://localhost:8080
```

常用命令：

```bash
npm run typecheck   # 类型检查（web + node 两套配置）
npm test            # 单元测试（node:test）
npm run build       # 类型检查 + 构建 + 产物自检
npm run dist:win    # 打包 Windows 安装包到 release/
```

> 在远程桌面或虚拟显卡环境下启动出现 GPU 崩溃时，可设置环境变量 `NOVA_DISABLE_GPU=1`（应用内置软件渲染兜底）。

## 更新与发布

客户端不信任任何未经签名的更新：`latest.yml`、`policy.json` 与安装包均由 Ed25519 私钥签名，客户端内嵌公钥，校验失败即拒绝安装。发版脚本位于 `scripts/`：

- `scripts/release.mjs` — 构建、签名、上传与版本切换
- `scripts/sign-update.mjs` — 生成并签名更新清单
- `scripts/verify-bundle.mjs` — 构建产物自检（每次构建都会运行）

发版流程、签名验证与回滚操作记录在维护文档中，普通使用者无需关心。

## 设计取舍

- **本地优先**：文件、终端与 Git 操作都在本机主进程执行，权限边界不依赖界面层判断。
- **可回退**：改动前生成工作区快照，回退不破坏用户自己的未跟踪文件。
- **默认收紧**：路径越界、命令规则、插件域名、更新签名都采用白名单与失败即拒绝。
- **上下文成本可见**：用量按消息回填，账单与余额变动同事务落账（幂等）。

## 许可证

本项目暂未附带开源许可证，默认保留所有权利。如需使用、修改或分发，请先联系作者。
