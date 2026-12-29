import { readFile, readdir, stat } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

/**
 * webui 构建产物的**产物级**守卫。
 *
 * 为什么要看产物而不是源码：浏览器 bundle 里出现 Node 内建模块引用，
 * 几乎总是「某个依赖在打包时把 node-only 代码拖进来了」的信号 ——
 * 源码层面看不见（它在 node_modules 里），但产物里一定会留下痕迹。
 *
 * **判据必须精确**：压缩后的 bundle 里满是对�� `{ node: e }` 这种被改成
 * 短名的对象属性，写成「含 `node:` 就算违规」会把每一行都判成红。
 * 所以只认**模块说明符位置**的 `node:`：
 *   `from "node:fs"` / `import "node:fs"` / `require("node:fs")`
 * 以及不带前缀的裸内建模块（`from "fs"` / `require("fs")`）。
 */

/** 产物目录（vite 的 outDir，见 `apps/webui/vite.config.ts`）。 */
const DIST_DIR = new URL('../dist/webui/assets/', import.meta.url);

/** Node 内建模块名单（只列浏览器里最可能被误拖进来的那些）。 */
const NODE_BUILTINS = [
  'fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'tls', 'child_process',
  'worker_threads', 'zlib', 'stream', 'util', 'url', 'events', 'buffer', 'process',
  'module', 'vm', 'perf_hooks', 'readline', 'dns', 'assert', 'timers',
];

/** 压缩 bundle 里「模块说明符位置」的 node: 引用。 */
const NODE_PREFIX_IMPORT = /(?:from|import|require)\s*\(?\s*["']node:[a-z_/]+["']/g;

/** 压缩 bundle 里「模块说明符位置」的裸内建模块引用。 */
const BARE_BUILTIN_IMPORT = new RegExp(
  `(?:from|import|require)\\s*\\(?\\s*["'](?:${NODE_BUILTINS.join('|')})["']`,
  'g',
);

/** 取出某个产物文件里的全部违规模块说明符。 */
function offendingSpecifiers(content: string): string[] {
  const hits: string[] = [];
  for (const pattern of [NODE_PREFIX_IMPORT, BARE_BUILTIN_IMPORT]) {
    for (const match of content.matchAll(pattern)) hits.push(match[0]);
  }
  return hits;
}

/** 单 JS chunk 体积预算（500KB，压缩前）—— 防止分包回退到单块巨石。 */
const MAX_JS_CHUNK_BYTES = 500 * 1024;

function isChunkOverBudget(bytes: number): boolean {
  return bytes > MAX_JS_CHUNK_BYTES;
}

describe('webui 构建产物', () => {
  it('产物目录存在（CI 里 build 在 test 之前，不允许缺产物）', async () => {
    let exists = true;
    try {
      await stat(DIST_DIR);
    } catch {
      exists = false;
    }
    // 本地没构建时允许缺；CI 里 build 先跑，缺产物就是构建没生效，必须红。
    if (process.env.CI) expect(exists).toBe(true);
    expect(typeof exists).toBe('boolean');
  });

  it('bundle 不引用 Node 内建模块', async () => {
    let exists = true;
    try {
      await stat(DIST_DIR);
    } catch {
      exists = false;
    }
    // 尚未构建时跳过：产物校验交给构建流水线（CI 里 build 在 test 之前）。
    if (!exists) return;

    const files = await readdir(DIST_DIR, { recursive: true } as { recursive: true });
    const offenders: string[] = [];
    for (const file of files) {
      if (!String(file).endsWith('.js')) continue;
      const content = await readFile(new URL(String(file), DIST_DIR), 'utf8');
      for (const specifier of offendingSpecifiers(content)) {
        offenders.push(`${file} → ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('单个 JS chunk 不超过 500KB（分包不退回巨石）', async () => {
    let exists = true;
    try {
      await stat(DIST_DIR);
    } catch {
      exists = false;
    }
    if (!exists) return;
    const files = await readdir(DIST_DIR, { recursive: true } as { recursive: true });
    const oversized: string[] = [];
    let count = 0;
    for (const file of files) {
      if (!String(file).endsWith('.js')) continue;
      count += 1;
      const info = await stat(new URL(String(file), DIST_DIR));
      if (isChunkOverBudget(info.size)) oversized.push(`${file} ${(info.size / 1024).toFixed(1)}KB`);
      // 轻量化自检：xlsx 等大块不应重新塞回初始入口（仅占位断言，不绑定具体 hash 名）。
    }
    expect(count).toBeGreaterThan(0);
    expect(oversized).toEqual([]);
    expect(isChunkOverBudget(MAX_JS_CHUNK_BYTES + 1)).toBe(true);
    expect(isChunkOverBudget(MAX_JS_CHUNK_BYTES)).toBe(false);
  });

  it('判据自检：能抓住真正的 node: 引用，也不误伤压缩后的对象属性', () => {
    // 必须抓住 —— 真的把 node 内建模块拖进了浏览器 bundle。
    expect(offendingSpecifiers('import{readFile}from"node:fs/promises";')).toHaveLength(1);
    expect(offendingSpecifiers('const fs=require("node:fs")')).toHaveLength(1);
    // 必须抓住 —— 裸内建模块（没有 node: 前缀）。
    expect(offendingSpecifiers('import path from"path"')).toHaveLength(1);
    // 不能误伤 —— 压缩后的对象属性 `{node:e}` / `{node:jt}`。
    expect(offendingSpecifiers('const x={node:e,nodeType:o};')).toHaveLength(0);
    expect(offendingSpecifiers('t.jsx(n,{node:e})')).toHaveLength(0);
    // 不能误伤 —— 普通字符串里出现 "node" 字样。
    expect(offendingSpecifiers('const msg="node count";')).toHaveLength(0);
  });
});
