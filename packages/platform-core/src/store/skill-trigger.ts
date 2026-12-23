/**
 * 技能**触发规则**（自动调用入口的规则面）。
 *
 * 一条规则 = 「命中哪些关键词 ⇒ 启用哪个技能 ⇒ 以什么方式启用」。
 *
 * 两种模式：
 * - `body`     —— 命中就把该技能的**正文**直接拼进系统提示（`<skills-active>`）。
 *   确定性强，但**必须**受限于规则条数与关键词精度：技能正文是**不可信输入**，
 *   误命中等于把不可信内容塞进系统提示（提示注入面）。
 * - `recommend` —— 命中只把该技能**推荐**给模型（`<skills-recommended>`），
 *   模型自己决定要不要用 `skill.read` 取正文。注入面小得多。
 *
 * 匹配逻辑是**纯函数**（见 `matchSkillTriggers`）：不碰 IO、可直接单测。
 */

/** 触发模式：`body` = 直接带正文；`recommend` = 只推荐给模型。 */
export type SkillTriggerMode = 'body' | 'recommend';

export interface SkillTriggerRecord {
  id: string;
  /** 规则归属租户。 */
  tenantId: string;
  /** 目标技能（`skills.skill_id`，同一技能的所有版本共享）。 */
  skillId: string;
  /** 命中关键词（任一命中即触发；大小写不敏感的子串匹配）。 */
  keywords: string[];
  mode: SkillTriggerMode;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** 命中统计：规则命中次数 / 最近一次命中时间 */
  hitCount?: number;
  lastHitAt?: string;
}

export interface SkillTriggerFilter {
  tenantId?: string;
  skillId?: string;
  enabled?: boolean;
  limit?: number;
}

/** 一次匹配的结果：按模式分组的技能 id（去重）。 */
export interface SkillTriggerMatch {
  /** 命中且要求**直接带正文**的技能 id。 */
  body: string[];
  /** 命中且只**推荐**给模型的技能 id。 */
  recommend: string[];
  /** 本次命中的规则 id（用于命中统计，按规则去重） */
  triggerIds: string[];
}

export const SKILL_TRIGGER_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS skill_triggers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  mode TEXT NOT NULL CHECK (mode IN ('body','recommend')),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_triggers_tenant ON skill_triggers(tenant_id, enabled);
`;

export const SKILL_TRIGGER_POSTGRES_DDL = `
CREATE TABLE IF NOT EXISTS skill_triggers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  mode TEXT NOT NULL CHECK (mode IN ('body','recommend')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_triggers_tenant ON skill_triggers(tenant_id, enabled);
`;

/** 关键词数组的存法（JSON 文本）。 */
export function parseTriggerKeywords(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0);
  }
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
      : [];
  } catch {
    // 老数据也可能是逗号分隔的裸串
    return value.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
  }
}

export function skillTriggerFromRow(row: Record<string, unknown>): SkillTriggerRecord {
  return {
    id: String(row.id ?? ''),
    tenantId: String(row.tenant_id ?? ''),
    skillId: String(row.skill_id ?? ''),
    keywords: parseTriggerKeywords(row.keywords),
    mode: row.mode === 'body' ? 'body' : 'recommend',
    enabled: row.enabled === 1 || row.enabled === true || row.enabled === '1',
    createdBy: String(row.created_by ?? ''),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    hitCount: Number(row.hit_count ?? 0),
    lastHitAt: row.last_hit_at ? String(row.last_hit_at) : undefined,
  };
}

export function skillTriggerWhereSqlite(filter: SkillTriggerFilter): { clause: string[]; args: unknown[] } {
  const clause: string[] = [];
  const args: unknown[] = [];
  if (filter.tenantId) {
    clause.push('tenant_id=?');
    args.push(filter.tenantId);
  }
  if (filter.skillId) {
    clause.push('skill_id=?');
    args.push(filter.skillId);
  }
  if (filter.enabled !== undefined) {
    clause.push('enabled=?');
    args.push(filter.enabled ? 1 : 0);
  }
  return { clause, args };
}

export function skillTriggerWherePostgres(filter: SkillTriggerFilter): { clause: string[]; args: unknown[] } {
  const clause: string[] = [];
  const args: unknown[] = [];
  if (filter.tenantId) {
    clause.push('tenant_id=$1');
    args.push(filter.tenantId);
  }
  if (filter.skillId) {
    clause.push(`skill_id=$${args.length + 1}`);
    args.push(filter.skillId);
  }
  if (filter.enabled !== undefined) {
    clause.push(`enabled=$${args.length + 1}`);
    args.push(filter.enabled);
  }
  return { clause, args };
}

/**
 * 关键词匹配 —— 任一关键词出现在用户消息里即命中（大小写不敏感的子串）。
 *
 * 关键词为空 = **不命中**（避免一条空规则把整租户的技能全带进来）。
 */
export function matchSkillTriggers(
  triggers: readonly SkillTriggerRecord[],
  message: string,
): SkillTriggerMatch {
  const text = (message ?? '').toLowerCase();
  const body: string[] = [];
  const recommend: string[] = [];
  const triggerIds: string[] = [];
  for (const trigger of triggers) {
    if (!trigger.enabled) continue;
    const keywords = trigger.keywords.map((keyword) => keyword.toLowerCase()).filter(Boolean);
    if (keywords.length === 0) continue;
    if (!keywords.some((keyword) => text.includes(keyword))) continue;
    const bucket = trigger.mode === 'body' ? body : recommend;
    if (!bucket.includes(trigger.skillId)) bucket.push(trigger.skillId);
    if (!triggerIds.includes(trigger.id)) triggerIds.push(trigger.id);
  }
  return { body, recommend, triggerIds };
}
