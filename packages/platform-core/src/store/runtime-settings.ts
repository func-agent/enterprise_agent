/**
 * 运行时设置（平台级键值，迁移 0015 `runtime_settings`）。
 *
 * 用途：平台管理员在控制台修改的存储维护开关（回收站保留期 / 孤儿 GC 模式），
 * 覆盖启动时的环境变量配置并持久化到数据库 —— 重启后仍生效。
 *
 * ⚠ DDL 同时被两处使用：
 * 1. 运行时 schema（SQLite / PostgreSQL 的 `*_METADATA_SCHEMA`）；
 * 2. 迁移 `0015_runtime_settings`（自包含，不 import 本文件 ——
 *    一致性由 `tests/library-migration.test.ts` 的 parity 用例守住；改这里必须同步改迁移）。
 */
export const RUNTIME_SETTINGS_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS runtime_settings (
  setting_key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const RUNTIME_SETTINGS_POSTGRES_DDL = `
CREATE TABLE IF NOT EXISTS runtime_settings (
  setting_key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
