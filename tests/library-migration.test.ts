import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  BASELINE_MIGRATION,
  LIBRARY_SPACE_MIGRATION,
  MIGRATIONS,
  SqliteMetadataStore,
  buildExpectedSqliteSchema,
  introspectSqliteSchema,
  isEmptyDiff,
  diffSchemas,
  runMigrations,
  SqliteMigrationDriver,
} from '@eap/platform-core';

let directory: string;
let sequence = 0;

function nextFile(): string {
  sequence += 1;
  return join(directory, `library-${sequence}.db`);
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'eap-library-migration-'));
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('资料空间增量迁移', () => {
  it('只有基线的老库接管基线并应用资料空间迁移', async () => {
    const db = new Database(nextFile());
    try {
      db.exec(BASELINE_MIGRATION.scripts.sqlite);
      const result = await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, { appliedBy: 'library-test' });
      expect(result.adopted).toEqual(['0001_baseline']);
      expect(result.plan.pending.map((definition) => definition.id)).toEqual(['0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
      expect(isEmptyDiff(diffSchemas(buildExpectedSqliteSchema(MIGRATIONS), introspectSqliteSchema(db)))).toBe(true);
    } finally {
      db.close();
    }
  });

  it('旧 0002 结构补列并替换唯一索引后升级到回收站结构', async () => {
    const db = new Database(nextFile());
    try {
      db.exec(BASELINE_MIGRATION.scripts.sqlite);
      db.exec(LIBRARY_SPACE_MIGRATION.scripts.sqlite);
      const result = await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, { appliedBy: 'library-test' });
      expect(result.adopted).toEqual(['0001_baseline', '0002_library_space']);
      expect(result.plan.pending.map((definition) => definition.id)).toEqual(['0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
      const columns = db.prepare('PRAGMA table_info(library_items)').all() as { name: string }[];
      expect(columns.some((column) => column.name === 'deleted_at')).toBe(true);
      const index = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_library_sibling_name_active'").get() as { sql: string };
      expect(index.sql).toContain('WHERE deleted_at IS NULL');
      expect(isEmptyDiff(diffSchemas(buildExpectedSqliteSchema(MIGRATIONS), introspectSqliteSchema(db)))).toBe(true);
    } finally {
      db.close();
    }
  });

  it('已经包含资料空间的当前库按最长前缀接管，不重复执行迁移', async () => {
    const file = nextFile();
    const store = new SqliteMetadataStore(file);
    await store.init();
    await store.init();
    await store.close();
    const db = new Database(file);
    try {
      const result = await runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, { appliedBy: 'library-test' });
      expect(result.adopted).toEqual(['0001_baseline', '0002_library_space', '0003_library_trash', '0004_workflow_v2_operations', '0005_workflow_tree_budget', '0006_workflow_budget_settled', '0007_skills', '0008_skill_triggers', '0009_knowledge_pdf', '0010_skill_app_and_trigger_stats', '0011_workflow_run_app_id', '0012_knowledge_contextual_status', '0013_library_acl_and_versions', '0014_library_item_acl', '0015_runtime_settings', '0016_knowledge_doc_versions', '0017_list_query_indexes', '0018_library_active_indexes']);
      expect(result.plan.pending).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('当前结构之外再出现未知表仍然拒绝接管', async () => {
    const file = nextFile();
    const store = new SqliteMetadataStore(file);
    await store.init();
    await store.init();
    await store.close();
    const db = new Database(file);
    try {
      db.exec('CREATE TABLE unexpected_library_drift (id TEXT)');
      await expect(runMigrations(new SqliteMigrationDriver(db), MIGRATIONS, { appliedBy: 'library-test' })).rejects.toThrow(/adopt_rejected|unexpected_library_drift/);
    } finally {
      db.close();
    }
  });

  it('迁移 0013（资料 ACL + 版本历史）双端自包含，DDL 与运行时 schema 同构', async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const sqlite = await readFile(resolve(root, 'packages/platform-core/src/store/migrations/0013_library_acl_and_versions/sqlite.ts'), 'utf8');
    const postgres = await readFile(resolve(root, 'packages/platform-core/src/store/migrations/0013_library_acl_and_versions/postgres.ts'), 'utf8');
    const runtime = await readFile(resolve(root, 'packages/platform-core/src/store/library-followups.ts'), 'utf8');
    for (const text of [sqlite, postgres]) {
      expect(text).not.toMatch(/from '\.\.\//);
      expect(text).not.toMatch(/from '@eap\//);
      expect(text).toContain('CREATE TABLE IF NOT EXISTS library_space_members');
      expect(text).toContain('CREATE TABLE IF NOT EXISTS library_item_versions');
      expect(text).toContain('PRIMARY KEY (tenant_id, space_id, subject_type, subject_id)');
      expect(text).toContain('PRIMARY KEY (tenant_id, item_id, version)');
      expect(text).toContain('CHECK (role IN (\'viewer\',\'editor\',\'owner\'))');
    }
    expect(sqlite).toContain('ALTER TABLE library_items ADD COLUMN version INTEGER NOT NULL DEFAULT 1;');
    expect(postgres).toContain('ALTER TABLE library_items ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;');
    expect(runtime).toContain('LIBRARY_FOLLOWUPS_SQLITE_DDL');
    expect(runtime).toContain('LIBRARY_FOLLOWUPS_POSTGRES_DDL');
  });

  it('迁移 0014（目录级 ACL）双端自包含且与运行时 schema 同构', async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const sqlite = await readFile(resolve(root, 'packages/platform-core/src/store/migrations/0014_library_item_acl/sqlite.ts'), 'utf8');
    const postgres = await readFile(resolve(root, 'packages/platform-core/src/store/migrations/0014_library_item_acl/postgres.ts'), 'utf8');
    const runtime = await readFile(resolve(root, 'packages/platform-core/src/store/library-followups.ts'), 'utf8');
    for (const text of [sqlite, postgres]) {
      expect(text).not.toMatch(/from '\.\.\//);
      expect(text).toContain('CREATE TABLE IF NOT EXISTS library_item_members');
      expect(text).toContain('PRIMARY KEY (tenant_id, item_id, subject_type, subject_id)');
      expect(text).toContain('CHECK (role IN (\'viewer\',\'editor\',\'owner\'))');
    }
    expect(runtime).toContain('CREATE TABLE IF NOT EXISTS library_item_members');
  });

  it('迁移 0015（运行时设置）双端自包含且与运行时 schema 同构', async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const sqlite = await readFile(resolve(root, 'packages/platform-core/src/store/migrations/0015_runtime_settings/sqlite.ts'), 'utf8');
    const postgres = await readFile(resolve(root, 'packages/platform-core/src/store/migrations/0015_runtime_settings/postgres.ts'), 'utf8');
    const runtime = await readFile(resolve(root, 'packages/platform-core/src/store/runtime-settings.ts'), 'utf8');
    for (const text of [sqlite, postgres]) {
      expect(text).not.toMatch(/from '\.\.\//);
      expect(text).not.toMatch(/from '@eap\//);
      expect(text).toContain('CREATE TABLE IF NOT EXISTS runtime_settings');
      expect(text).toContain('setting_key TEXT PRIMARY KEY');
    }
    expect(runtime).toContain('RUNTIME_SETTINGS_SQLITE_DDL');
    expect(runtime).toContain('RUNTIME_SETTINGS_POSTGRES_DDL');
    expect(runtime).toContain('CREATE TABLE IF NOT EXISTS runtime_settings');
  });
});
