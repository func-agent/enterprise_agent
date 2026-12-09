/**
 * **迁移脚本的 checksum**（Batch 1 / B6 设计稿 §3.1）。
 *
 * ## 覆盖**两端**脚本
 *
 * checksum 覆盖该版本的**全部方言脚本**（SQLite + PostgreSQL 拼起来算一个值）——
 * 这样「只改了 SQLite 侧的脚本」也会被发现。
 * 只算当前方言的话，改了另一端的脚本不会被察觉，
 * 等于给「两端脚本必须一起改」这条纪律留了个洞。
 *
 * ## 为什么不用「文件内容」
 *
 * 因为脚本在本仓是 **`.ts` 模块导出 SQL 字符串**（不是 `.sql` 文件）——
 * 后端构建是纯 `tsc -b`，**不复制** `.sql` 资源到 `dist/`，
 * 运行时按路径读文件在打包形态下会找不到。
 * 详见 `docs/storage-migration-design.md` §3.2 的偏离说明。
 */
import { createHash } from 'node:crypto';
import type { MigrationDefinition } from './types.js';

/**
 * 分隔符 —— 防止两段脚本的边界被「拼接错位」掩盖。
 *
 * 用一行不可能出现在 SQL 里的注释行做分隔。
 */
const SEPARATOR = '\n-- migration-checksum-separator --\n';

/**
 * 计算一条迁移的 checksum（sha256 十六进制）。
 *
 * 覆盖：两端主脚本 + 两端「不能进事务」的语句。
 * 后者也算进去 —— 它们同样是这条迁移的一部分，被改了就得被发现。
 *
 * @param definition 迁移定义。
 * @returns 十六进制 sha256。
 */
export function computeMigrationChecksum(definition: MigrationDefinition): string {
  const canonical = [
    definition.scripts.sqlite,
    definition.scripts.postgres,
    (definition.nonTransactional?.sqlite ?? []).join('\n'),
    (definition.nonTransactional?.postgres ?? []).join('\n'),
  ].join(SEPARATOR);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
