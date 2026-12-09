/**
 * **结构 diff 模块的公共导出**（Batch 1 / B6 设计稿 §4.2 / §4.3）。
 *
 * 组成：
 * - `types.ts` —— 快照与差异的类型（纯数据，可 JSON 序列化）；
 * - `diff.ts` —— **纯函数**的比对与报告；
 * - `sqlite-introspect.ts` / `pg-introspect.ts` —— 两端的**只读**结构采集；
 * - `expected.ts` —— 用**影子库**生成期望结构；
 * - `adopt.ts` —— 存量库接管的**判定**（符合才登记，不符合就出报告）。
 */
export * from './types.js';
export * from './diff.js';
export * from './sqlite-introspect.js';
export * from './pg-introspect.js';
export * from './expected.js';
export * from './adopt.js';
export * from './objects.js';
