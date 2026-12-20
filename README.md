# Nova 桌面客户端

《智能系统开发》期末大作业作品 —— **Nova 软件开发智能体** 的前端（Electron 桌面应用）。

## 技术栈

- Electron + React 18 + TypeScript + Vite（electron-vite）
- 状态管理：自研轻量 store / hooks；样式：Tailwind CSS（浅色克制配色，自研组件）
- 图标：lucide-react 矢量图标（界面不使用 Emoji）
- 后端通信：REST + SSE（流式对话），开发态经 Vite 代理访问 `http://localhost:8080`

## 运行

前置：已按 `../llm_Server/README.md` 启动后端（8080），并按需启动网关 `../test_llm`（5000）。

```bash
npm install
npm run dev
```

> 若在远程桌面 / 虚拟显卡环境启动 Electron 出现 GPU 崩溃，可设置环境变量 `NOVA_DISABLE_GPU=1` 后再运行（应用内置软件渲染兜底）。

其他命令：

```bash
npm run typecheck   # 类型检查（web + node 两套配置）
npm test            # node:test 单元测试
npm run build       # 构建（typecheck + electron-vite build + 产物自检）
```

## 默认账号

演示管理员账号：`13800000000`（或 `admin@example.com`），密码 `Admin@123456`。

## 功能入口

| 界面 | 说明 |
|---|---|
| 登录 / 注册 | 账号密码、邮箱验证码、找回密码 |
| 新任务页 | 任务输入框、常见任务快捷入口、模型选择、权限模式（完全访问 / 审批）、添加图片与附件 |
| 对话页 | 流式回答、思考过程折叠、工具调用卡片（命令执行 / 文件读写 / 读取项目记忆 / 子代理）、任务计费、消息反馈、历史与回退（回收站撤销） |
| 插件市场 | 技能与 MCP 服务目录、安装 / 卸载（按设备隔离） |
| 钱包 | 账户余额、充值入口、最近资金流水 |
| 设置 | 账号资料、模型与参数（按模型覆盖采样参数与上下文预算）、记忆开关与云端记忆编辑、运行环境、权限、软件更新 |
| 管理后台 | 见 `../llm_Server/admin-ui`（Web 端，订单 / 用户资金 / 定价 / 模型 / 自检 / 对账 / 审计 / 管理员） |

## 相关仓库

- 后端服务：[llm_Server](../llm_Server)
- 对话网关：[test_llm](../test_llm)
