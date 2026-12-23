/**
 * **技能（Skill）** —— 对齐官方 AgentScope 的 Skills 契约（见
 * `docs/agentscope-comparison.md` §2.1「Skills（SKILL.md）」一行）。
 *
 * ## 官方契约（`@agentscope-ai/agentscope` 0.0.15 实测源码）
 *
 *  · 技能是**文件系统上的 SKILL.md**：YAML frontmatter（`name` / `description`）+ Markdown 正文；
 *  · `Toolkit.getSkillsPrompt()` 生成 `<skills-system>` 目录段，逐条列
 *    `<skill><name/><description/><location/></skill>`，并写明
 *    「**Skill names are NOT callable functions**」；
 *  · 内置 `Skill` 工具（入参 `{ name }`）读取该技能的 SKILL.md 全文；
 *    开关是 `new Toolkit({ builtInSkillTool: true })` —— 官方自己就把
 *    「是否允许模型读技能正文」做成了开关。
 *
 * ## 本平台的差异（都是**更严**，不是更松）
 *
 *  · **事实来源是库，不是文件系统**：正文在控制台在线编辑（产品决定），
 *    因此目录段里的 `<location>` 换成**技能 ID + 版本号**，不暴露服务器路径；
 *  · 正文仍以 **SKILL.md 原文**存取（frontmatter + Markdown）⇒ 将来可直接导出成
 *    目录喂给官方 AgentScope，反向也能导入，两边格式不打架；
 *  · 写操作（创建 / 编辑 / 发布 / 下线）**仅平台管理员**；
 *  · 正文里声明的 `allowed-tools` 是**收窄**工具集（不能放宽权限），
 *    且其中的写操作仍走既有 HITL 审批链。
 */
import type { SensitivityLevel } from '../types.js';
import { escapeLikePattern } from './library.js';

/** 技能作用域：平台级跨租户可见，租户级只本租户可见。 */
export type SkillScope = 'platform' | 'tenant';

/** 技能状态：草稿 / 已发布 / 已归档。 */
export type SkillStatus = 'draft' | 'published' | 'archived';

/** 技能记录（一个版本一行）。 */
export interface SkillRecord {
  /** 版本行 ID（UUID） */
  id: string;
  /** 稳定技能标识（同一技能的所有版本共享） */
  skillId: string;
  /** 归属租户；平台级技能记为 `__platform__` */
  tenantId: string;
  scope: SkillScope;
  /** frontmatter 的 name */
  name: string;
  /** frontmatter 的 description —— 目录段里给模型看的那句话 */
  description: string;
  /** 版本号（同一 skillId 下从 1 递增） */
  version: number;
  status: SkillStatus;
  /** Markdown 正文（不含 frontmatter） */
  bodyMd: string;
  /** frontmatter 的 allowed-tools（收窄用的工具名白名单） */
  allowedTools: string[];
  /**
   * 应用级绑定：非空时只有 `appId` 命中其中一项的应用会话能看见/使用该技能；
   * 空数组 = 不限应用（全局可见，兼容既有技能）。
   */
  appIds?: string[];
  sensitivity: SensitivityLevel;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  publishedBy?: string;
}

/** 平台级技能的归属租户标记。 */
export const PLATFORM_SKILL_TENANT = '__platform__';

/** 列表默认条数与上限（与工作流模板同一量级）。 */
export const SKILL_LIST_LIMIT_DEFAULT = 50;
export const SKILL_LIST_LIMIT_MAX = 200;

/** 归一列表条数：非整数回落默认、超限截断。 */
export function resolveSkillListLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return SKILL_LIST_LIMIT_DEFAULT;
  const n = Math.trunc(limit);
  if (n < 1) return SKILL_LIST_LIMIT_DEFAULT;
  return Math.min(n, SKILL_LIST_LIMIT_MAX);
}

/** 技能的 frontmatter 形态（与 SKILL.md 一致）。 */
export interface SkillFrontmatter {
  name?: string;
  description?: string;
  /** 收窄用的工具名白名单（逗号分隔，与 Claude Code 的 allowed-tools 同形）。 */
  'allowed-tools'?: string;
  [key: string]: unknown;
}

/**
 * 解析 SKILL.md 原文 → frontmatter + 正文。
 *
 * 只支持**最简**的 frontmatter：`---` 包裹的 `key: value` 行。
 * 解析不了就当「没有 frontmatter」（正文照常可用）—— 与官方 `matter()` 解析失败
 * 时跳过该技能不同：我们**不丢技能**，只是拿不到元数据（用调用方给的兜底值）。
 */
export function parseSkillDocument(raw: string): { frontmatter: SkillFrontmatter; bodyMd: string } {
  const text = raw ?? '';
  if (!/^---\r?\n/.test(text.trimStart())) {
    return { frontmatter: {}, bodyMd: text };
  }
  const normalized = text.replace(/^\s+/, '');
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return { frontmatter: {}, bodyMd: text };
  const head = normalized.slice(normalized.indexOf('\n') + 1, end);
  const bodyMd = normalized.slice(end + 4).replace(/^\r?\n/, '');
  const frontmatter: SkillFrontmatter = {};
  for (const line of head.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_\-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    frontmatter[key] = value;
  }
  return { frontmatter, bodyMd };
}

/** frontmatter + 正文 → SKILL.md 原文（导出给官方 AgentScope 时可直接用）。 */
export function renderSkillDocument(input: {
  name: string;
  description: string;
  bodyMd: string;
  allowedTools?: readonly string[];
}): string {
  const lines = ['---', `name: ${input.name}`, `description: ${input.description}`];
  if (input.allowedTools && input.allowedTools.length > 0) {
    lines.push(`allowed-tools: ${input.allowedTools.join(', ')}`);
  }
  lines.push('---', '');
  return `${lines.join('\n')}\n${input.bodyMd.trim()}\n`;
}

/** `app_ids` 列（JSON 文本）→ 字符串数组；坏数据按空数组（= 全局）处理。 */
export function parseAppIds(value: unknown): string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))];
  }
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return [...new Set(parsed.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))];
    }
  } catch {
    // 容错：老数据/手写值可能是逗号分隔
  }
  return [...new Set(value.split(',').map((item) => item.trim()).filter((item) => item.length > 0))];
}

/** 应用级可见性：未绑定应用（appIds 为空）的技能对所有应用可见；绑定后只对命中的应用可见。 */
export function skillVisibleForApp(record: { appIds?: readonly string[] }, appId?: string | null): boolean {
  const bound = (record.appIds ?? []).filter(Boolean);
  if (bound.length === 0) return true;
  const app = String(appId ?? '').trim();
  return app.length > 0 && bound.includes(app);
}

/** 只把 `allowed-tools` 字段解析成数组（逗号/空格分隔）。 */
export function parseAllowedTools(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value !== 'string') return [];
  return value.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
}

/** 技能目录项（给模型看的最小信息）。 */
export interface SkillCatalogEntry {
  id: string;
  skillId: string;
  name: string;
  description: string;
  version: number;
  scope: SkillScope;
  allowedTools: string[];
  /** 版本状态（控制台列表据此显示「状态」列与可用操作）。 */
  status?: SkillStatus;
  /** 应用级绑定：空 = 全局可见；非空 = 只有这些应用可见。 */
  appIds?: string[];
}

/**
 * 生成**与官方同构**的 `<skills-system>` 目录段。
 *
 * 与官方 `Toolkit.getSkillsPrompt()` 的差别只有一处：`<location>` 放
 * `技能ID@版本`（官方放文件系统路径）—— 平台不暴露服务器路径。
 */
export function renderSkillsSystemPrompt(entries: readonly SkillCatalogEntry[]): string {
  if (!entries.length) return '';
  const skillsXml = entries
    .map(
      (entry) =>
        `<skill>\n<name>${entry.name}</name>\n<description>${entry.description}</description>\n` +
        `<location>${entry.skillId}@v${entry.version}</location>\n</skill>`,
    )
    .reduce((acc, item) => acc + `\n${item}\n`, '');
  return `<skills-system>
## What are Skills?
Skills are packages of domain expertise that extend your capabilities.

## Important: How to Use Skills
**Skill names are NOT callable functions.** You cannot call a skill directly by its name.
${skillsXml}
</skills-system>`;
}

/** 技能列表的过滤条件（两端共用）。 */
export interface SkillFilter {
  /** `tenant` = 平台级 + 本租户可见；`all` = 全部（管理面）。 */
  visibility?: 'tenant' | 'all';
  tenantId?: string;
  scope?: SkillScope;
  status?: SkillStatus;
  skillId?: string;
  /** 名称/描述模糊匹配（大小写不敏感，`%`/`_` 按字面量处理）。 */
  q?: string;
}

/** SQLite 版过滤子句（`?` 占位）。 */
export function skillWhereSqlite(filter: SkillFilter): { clause: string[]; args: unknown[] } {
  const clause: string[] = [];
  const args: unknown[] = [];
  if (filter.visibility !== 'all') {
    clause.push("(scope='platform' OR tenant_id=?)");
    args.push(filter.tenantId ?? '');
  }
  if (filter.scope) {
    clause.push('scope=?');
    args.push(filter.scope);
  }
  if (filter.status) {
    clause.push('status=?');
    args.push(filter.status);
  }
  if (filter.skillId) {
    clause.push('skill_id=?');
    args.push(filter.skillId);
  }
  if (filter.q) {
    clause.push("(name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')");
    const pattern = `%${escapeLikePattern(filter.q)}%`;
    args.push(pattern, pattern);
  }
  return { clause, args };
}

/**
 * PostgreSQL 版过滤子句（`$n` 占位）。
 *
 * ⚠ 占位符编号必须**按实际入参顺序**递增 —— 写死 `$1` 在多条件时会错位，
 * PG 报 “could not determine data type of parameter $N”。
 */
export function skillWherePostgres(filter: SkillFilter): { clause: string[]; args: unknown[] } {
  const clause: string[] = [];
  const args: unknown[] = [];
  const next = (): string => `$${args.length + 1}`;
  if (filter.visibility !== 'all') {
    clause.push(`(scope='platform' OR tenant_id=${next()})`);
    args.push(filter.tenantId ?? '');
  }
  if (filter.scope) {
    clause.push(`scope=${next()}`);
    args.push(filter.scope);
  }
  if (filter.status) {
    clause.push(`status=${next()}`);
    args.push(filter.status);
  }
  if (filter.skillId) {
    clause.push(`skill_id=${next()}`);
    args.push(filter.skillId);
  }
  if (filter.q) {
    const first = args.length + 1;
    clause.push(`(name LIKE $${first} ESCAPE '\\' OR description LIKE $${first + 1} ESCAPE '\\')`);
    const pattern = `%${escapeLikePattern(filter.q)}%`;
    args.push(pattern, pattern);
  }
  return { clause, args };
}

/** 数据库行 → 技能记录（两端共用；`allowed_tools` 是 JSON 文本）。 */
export function skillFromRow(row: Record<string, unknown>): SkillRecord {
  let allowedTools: string[] = [];
  try {
    const parsed = JSON.parse(String(row.allowed_tools ?? '[]'));
    if (Array.isArray(parsed)) allowedTools = parsed.map((item) => String(item));
  } catch {
    allowedTools = [];
  }
  return {
    id: String(row.id),
    skillId: String(row.skill_id),
    tenantId: String(row.tenant_id),
    scope: row.scope as SkillScope,
    name: String(row.name),
    description: String(row.description),
    version: Number(row.version ?? 1),
    status: row.status as SkillStatus,
    bodyMd: String(row.body_md ?? ''),
    allowedTools,
    appIds: parseAppIds(row.app_ids),
    sensitivity: (row.sensitivity ?? 'internal') as SensitivityLevel,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    publishedAt: (row.published_at as string | null) ?? undefined,
    publishedBy: (row.published_by as string | null) ?? undefined,
  };
}

// ── 建表 DDL（两端各一份；与迁移 0007 保持一致）─────────────────────

export const SKILL_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('platform','tenant')),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('draft','published','archived')),
  body_md TEXT NOT NULL DEFAULT '',
  allowed_tools TEXT NOT NULL DEFAULT '[]',
  sensitivity TEXT NOT NULL DEFAULT 'internal',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  published_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_skills_skill ON skills(skill_id, version);
CREATE INDEX IF NOT EXISTS idx_skills_scope ON skills(tenant_id, scope, status);
`;

export const SKILL_POSTGRES_DDL = `
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('platform','tenant')),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('draft','published','archived')),
  body_md TEXT NOT NULL DEFAULT '',
  allowed_tools TEXT NOT NULL DEFAULT '[]',
  sensitivity TEXT NOT NULL DEFAULT 'internal',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  published_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_skills_skill ON skills(skill_id, version);
CREATE INDEX IF NOT EXISTS idx_skills_scope ON skills(tenant_id, scope, status);
`;
