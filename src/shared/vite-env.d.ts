/// <reference types="vite/client" />

// 让 tsconfig.node（主进程 / preload）也能识别 `import.meta.env`。
// 渲染层已有自己的 src/renderer/src/vite-env.d.ts，这里是为主进程补齐。
