import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * 与 apps/webui/vite.config.ts、apps/webui/tsconfig.json 保持同一套契约 alias。
 *
 * tests/ 下有 5 个用例直接 import apps/webui 的源码（workflow-ui、approval-permissions、
 * oidc-identity、webui-agui、sha256），webui 现在从后端源码取契约，所以这里必须同步，
 * 否则这些用例会解析到 @eap/workflow-core 的包入口（dist + node:crypto）而失败。
 */
export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@eap\/workflow-core\/(.*)$/,
        replacement: resolve(__dirname, 'packages/workflow-core/src/$1'),
      },
      {
        find: /^@eap\/platform-core\/types$/,
        replacement: resolve(__dirname, 'packages/platform-core/src/types.ts'),
      },
    ],
  },
  test: {
    include: ['tests/**/*.test.ts'],
    // 测试固定按开发模式跑（见 tests/setup.ts）；生产默认值已改为 false
    setupFiles: ['tests/setup.ts'],
    environment: 'node',
    testTimeout: 20_000,
    // 真实 PG / Redis 套件的 beforeAll 要做「建独立库 + 全量 init() 迁移」，
    // 并行跑全量时会抢连接：20s 默认值偶发不够（2026-12-24 实测 auth-epoch /
    // knowledge-pdf-store-pg / storage-migration-concurrency 的 hook 超时）；
    // 用例本身的 20s testTimeout 保持不变（防止个别慢用例被掩盖）。
    hookTimeout: 60_000,
    pool: 'forks',
  },
});
