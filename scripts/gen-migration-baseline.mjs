#!/usr/bin/env node
/**
 * **生成迁移 V1 baseline 的冻结快照**（Batch 1 / B6）。
 *
 * ## 这个脚本存在的理由
 *
 * 迁移的 V1 是「**把今天的结构固化下来**」。它必须是**快照**，不是活引用：
 * 如果 V1 直接 `import` 活的 DDL 常量，那么**任何人改一次 DDL，
 * V1 的 checksum 就变了** —— 而 V1 可能已经应用到生产库上了，
 * 于是所有库都会在下次启动时报「checksum 不一致」。
 *
 * 所以 V1 是一份**拷贝**，由本脚本从活 DDL 生成一次，之后**冻结**。
 *
 * ## 为什么脚本会「拒绝覆盖」
 *
 * 已发布的迁移**不可修改**（设计稿 §3.2）。
 * 如果 V1 需要变更，正确做法是**新增 `0002_xxx`**，
 * 而不是重新生成 `0001_baseline`。
 * 所以本脚本在目标文件已存在时**直接失败**并说明该怎么办 ——
 * 免得有人「顺手重新生成一下」，把历史改了。
 *
 * ## 用法
 *
 * ```bash
 * # 生成（仅在 V1 还不存在时）
 * node scripts/gen-migration-baseline.mjs
 *
 * # 只看会生成什么，不落盘
 * node scripts/gen-migration-baseline.mjs --dry-run
 * ```
 */
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'packages/platform-core/src/store/migrations/0001_baseline');
const DRY_RUN = process.argv.includes('--dry-run');

/** 把 SQL 变成 TypeScript 模板字符串里的安全字面量。 */
function toTemplateLiteral(sql) {
  return sql.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

/** 生成一个方言脚本模块。 */
function renderModule(dialect, sql) {
  return `/**
 * V1 baseline 的 **${dialect}** 脚本 —— **冻结快照，勿改**。
 *
 * 由 \`scripts/gen-migration-baseline.mjs\` 从活 DDL 生成一次。
 * 已发布的迁移不可修改：改脚本 = 改历史 = 已应用的库会报 checksum 不一致。
 * 需要改结构请**新增** \`0002_xxx\`。
 */
export const SQL = \`
${toTemplateLiteral(sql)}
\`;
`;
}

async function main() {
  // —— **先**检查 V1 是否已存在。
  //
  // 顺序很重要：这道守卫必须在读构建产物**之前**判 ——
  // ① 守卫的提示才是准的（用户要的是「别重新生成」，不是「先 build」）；
  // ② 守卫本身**不依赖** dist → 没有构建产物时它依然守得住，
  //    也才能被测试直接覆盖（`tests/migration-baseline.test.ts`）。
  const targetFiles = [
    join(OUT_DIR, 'sqlite.ts'),
    join(OUT_DIR, 'postgres.ts'),
  ];
  const existing = targetFiles.filter((file) => existsSync(file));
  if (existing.length > 0) {
    console.error('❌ V1 baseline 已存在，本脚本拒绝覆盖：');
    for (const file of existing) console.error(`   ${file}`);
    console.error('');
    console.error('   已发布的迁移**不可修改** —— 改了 checksum 就变了，');
    console.error('   已经应用过 V1 的库会在下次启动时报「checksum 不一致」。');
    console.error('   要改结构请**新增** `0002_xxx` 迁移。');
    process.exit(1);
  }

  // —— 从**构建产物**读，保证拿到的是编译后的真实 DDL（含工作流表拼接）。
  const core = await import(pathToFileURL(join(ROOT, 'packages/platform-core/dist/index.js')).href);
  const sqlite = core.SQLITE_METADATA_SCHEMA;
  const postgres = core.PG_METADATA_SCHEMA;
  if (!sqlite || !postgres) {
    console.error('❌ 读不到 SQLITE_METADATA_SCHEMA / PG_METADATA_SCHEMA');
    console.error('   先跑 `npx tsc -b packages/platform-core` 再试。');
    process.exit(2);
  }

  const targets = [
    { file: join(OUT_DIR, 'sqlite.ts'), content: renderModule('sqlite', sqlite) },
    { file: join(OUT_DIR, 'postgres.ts'), content: renderModule('postgres', postgres) },
  ];

  if (DRY_RUN) {
    console.log('（dry-run，不落盘）将生成：');
    for (const target of targets) {
      console.log(`   ${target.file}（${target.content.length} 字符）`);
    }
    return;
  }

  mkdirSync(OUT_DIR, { recursive: true });
  for (const target of targets) {
    writeFileSync(target.file, target.content, 'utf8');
    console.log(`✅ 已生成 ${target.file}`);
  }
  console.log('');
  console.log('   记得补 `0001_baseline/index.ts`（导出 MigrationDefinition）。');
}

await main();
