/**
 * 共享类型总入口（barrel）。
 *
 * <p>这个文件原来是 1496 行、120 个类型平铺在一起 —— 找一个类型要靠搜索，改一处
 * 契约要滚动几屏才看到同类定义。现在按域拆进 `shared/types/`：</p>
 *
 * <ul>
 *   <li>`account` —— 登录 / 用户资料 / 钱包 / 错误码</li>
 *   <li>`chat` —— 会话、消息、SSE 事件、附件、图片、流式与视图状态</li>
 *   <li>`agent` —— 检查点、文件变更记账、模型目录、提示词模板</li>
 *   <li>`sandbox` —— 两维权限模型、授权、规则、动作画像</li>
 *   <li>`plugin` —— 本地技能与插件市场</li>
 *   <li>`platform` —— MCP、Electron 桥、运行时探测与安装</li>
 * </ul>
 *
 * <p>**对外接口保持不变**：全部 `export *` 重导出，main 的 16 个文件与 renderer 的
 * 47 个文件继续 `from '@shared/types'` 即可，import 路径一个字都不用改。</p>
 */
export * from './types/account'
export * from './types/agent'
export * from './types/chat'
export * from './types/platform'
export * from './types/plugin'
export * from './types/sandbox'
