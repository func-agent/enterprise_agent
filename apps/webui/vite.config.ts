import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

/**
 * 前端构建配置 —— 产物输出到仓库根 dist/webui，由部署层统一分发。
 */
// 本地/CI 联调时允许把反代目标指到非默认网关与 Agent 端口（默认保持 8080 / 8090）。
const GATEWAY_PROXY_TARGET = process.env.WEBUI_PROXY_GATEWAY?.trim() || 'http://127.0.0.1:8080';
const AGENT_PROXY_TARGET = process.env.WEBUI_PROXY_AGENT?.trim() || 'http://127.0.0.1:8090';

export default defineConfig({
  root: __dirname,
  // tailwindcss() —— Tailwind 4 的 Vite 插件，负责处理 src/styles.css
  // 里的 @import "tailwindcss" 与 @theme 令牌。
  plugins: [react(), tailwindcss()],
  /**
   * 契约直连后端源码。
   *
   * 工作流与身份契约（节点类型、分支取值、schema/impl 版本、内置输出字段、
   * 角色集合）以前在前端各抄一份，靠注释「一一对应」维持，改一边就静默漂移。
   * 这里把 @eap/workflow-core/* 与 @eap/platform-core/types 指到**源码**而不是
   * 包入口的 dist —— 入口 index.ts 会 re-export concurrency.ts，那里面 import 了
   * node:crypto，浏览器打不进去；指到源码只会拉进真正用到的纯 TS 文件。
   *
   * 指到源码同时避开了构建顺序问题：webui 不再依赖 workflow-core 先产出 dist，
   * `npm run build:web` 单独跑也不会失败。
   */
  resolve: {
    alias: [
      {
        find: /^@eap\/workflow-core\/(.*)$/,
        replacement: resolve(__dirname, '../../packages/workflow-core/src/$1'),
      },
      {
        find: /^@eap\/platform-core\/types$/,
        replacement: resolve(__dirname, '../../packages/platform-core/src/types.ts'),
      },
    ],
  },
  server: {
    port: 5173,
    host: true,
    proxy: {
      // 本地开发时把网关与 Agent 接口转发到 Vite 服务，避免跨域。
      '/v1': { target: GATEWAY_PROXY_TARGET, changeOrigin: true, xfwd: true },
      '/api': { target: AGENT_PROXY_TARGET, changeOrigin: true, xfwd: true },
      // AG-UI 标准协议端点 —— agent-core 的 POST /ag-ui（SSE）。
      '/ag-ui': { target: AGENT_PROXY_TARGET, changeOrigin: true, xfwd: true },
    },
  },
  /**
   * 生产预览（vite preview）与 server.proxy 同构。
   *
   * 控制台前端走**同源相对路径**请求后端（见 src/api.ts 的 GATEWAY_URL /
   * AGENT_URL），由这一层反代到网关与 Agent 内核。这样浏览器只与 5173 通信，
   * 控制台经公网 IP 访问时不必额外开放 8080 / 8090 ——
   * 外网暴露面只剩「控制台 5173 + Keycloak 8082」。
   *
   * `xfwd: true` 让 http-proxy 带上 `x-forwarded-host`（原始 Host）。
   * 必须保留 —— 否则反代会改写 Host 头，网关按 Host 生成 Keycloak 地址时
   * 会把公网访问者错误地指向 127.0.0.1。
   */
  preview: {
    port: 5173,
    host: true,
    proxy: {
      '/v1': { target: GATEWAY_PROXY_TARGET, changeOrigin: true, xfwd: true },
      '/api': { target: AGENT_PROXY_TARGET, changeOrigin: true, xfwd: true },
      // AG-UI 标准协议端点 —— 与 server.proxy 同构，同样反代到 agent-core。
      '/ag-ui': { target: AGENT_PROXY_TARGET, changeOrigin: true, xfwd: true },
    },
  },
  build: {
    outDir: '../../dist/webui',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        /**
         * 把体积大且变动频率不同的第三方库拆开：
         *   - React 运行时（长期缓存）
         *   - 聊天/Markdown 渲染栈（assistant-ui / unified / remark）
         *   - 工作流画布（@xyflow）
         *   - Radix UI 与图标
         * 业务页按路由懒加载，这里再拆 vendor 子块，避免 ChatPage 等单块过大。
         */
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          // 只拆「独立的重量级渲染栈」，React 运行时/Radix 等交给 Rollup 自动共享，
          // 避免把 React 与其生态拆成互相引用的两个 chunk 触发初始化顺序问题。
          if (id.includes('@xyflow') || id.includes('/reactflow/')) return 'vendor-flow';
          if (id.includes('@assistant-ui')) return 'vendor-assistant';
          if (id.includes('remark-') || id.includes('/unified/')
            || id.includes('/micromark') || id.includes('/mdast-') || id.includes('/hast-')
            || id.includes('/unist-') || id.includes('/mdurl/') || id.includes('/markdown-')) return 'vendor-markdown';
          if (id.includes('@ag-ui')) return 'vendor-ag-ui';
          return undefined;
        },
      },
    },
  },
});
