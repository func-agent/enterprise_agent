/**
 * Agent / 运行时 领域 API（从 api.ts 拆出；通过 api.ts 再导出保持既有导入不变）。
 */
import {
  AGENT_URL, GATEWAY_URL, request, unwrap
} from './http';
import type { AgentMessage, AgentToolSpec, ChatResponse, SessionSummary } from '../types';

/* ------------------------------------------------------------------ *
 * Agent（端口 8090）
 * ------------------------------------------------------------------ */

export async function listSessions(signal?: AbortSignal): Promise<SessionSummary[]> {
  return unwrap<SessionSummary[]>(await request(AGENT_URL, '/api/sessions', { signal }));
}

export async function listMessages(sessionId: string, signal?: AbortSignal): Promise<AgentMessage[]> {
  return unwrap<AgentMessage[]>(
    await request(AGENT_URL, `/api/sessions/${encodeURIComponent(sessionId)}/messages`, { signal }),
  );
}

/**
 * 读取会话的**常驻技能**（本会话每轮都自动带正文）。
 */
export async function getSessionSkillIds(sessionId: string, signal?: AbortSignal): Promise<string[]> {
  const payload = await request<{ data?: { skillIds?: string[] } }>(
    AGENT_URL,
    `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
    { signal },
  );
  return payload.data?.skillIds ?? [];
}

/** 改会话的常驻技能（钉住 / 取消钉住）。 */
export async function setSessionSkillIds(
  sessionId: string,
  skillIds: string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const payload = await request<{ data?: { skillIds?: string[] } }>(
    AGENT_URL,
    `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
    { method: 'PATCH', body: { skillIds }, signal },
  );
  return payload.data?.skillIds ?? [];
}

export async function deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
  await request<void>(AGENT_URL, `/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', signal });
}

export async function listAgentTools(signal?: AbortSignal): Promise<AgentToolSpec[]> {
  return unwrap<AgentToolSpec[]>(await request(AGENT_URL, '/api/tools', { signal }));
}

export interface ChatInput {
  message: string;
  sessionId?: string;
  appId?: string;
  model?: string;
}

/**
 * 发起一次对话。
 *
 * 注意：后端 agent-core 读取的是 `sessionId` / `appId`（驼峰），
 * 而网关 OpenAI 兼容层读取 `session_id` / `app_id`（下划线）。
 * 此处同时下发两种写法，兼容两端实现。
 */
export async function chat(input: ChatInput, signal?: AbortSignal): Promise<ChatResponse> {
  const body: Record<string, unknown> = { message: input.message };
  if (input.sessionId) {
    body.sessionId = input.sessionId;
    body.session_id = input.sessionId;
  }
  if (input.appId) {
    body.appId = input.appId;
    body.app_id = input.appId;
  }
  if (input.model) body.model = input.model;

  return request<ChatResponse>(AGENT_URL, '/api/chat', { method: 'POST', body, signal });
}

/* ===== 对象存储孤儿巡检（平台管理员） ===== */

export interface StorageOrphanScan {
  prefix: string;
  objectTotal: number;
  referencedObjectCount: number;
  orphanCount: number;
  orphans: string[];
  truncated: boolean;
  ignoredPrefixes: string[];
}

export interface StorageOrphanPurgeResult {
  dryRun: boolean;
  matchedCount: number;
  deleted: number;
  remaining?: number;
  wouldDelete?: string[];
  deletedKeys?: string[];
  skipped?: string[];
}

export async function fetchStorageOrphans(prefix?: string, signal?: AbortSignal): Promise<StorageOrphanScan> {
  const query = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
  const payload = await request<{ data: StorageOrphanScan }>(
    GATEWAY_URL,
    `/v1/admin/storage/orphans${query}`,
    { signal },
  );
  return payload.data;
}

export async function purgeStorageOrphans(
  input: { keys?: string[]; prefix?: string; confirm?: boolean } = {},
): Promise<StorageOrphanPurgeResult> {
  const payload = await request<{ data: StorageOrphanPurgeResult }>(
    GATEWAY_URL,
    '/v1/admin/storage/orphans/purge',
    { method: 'POST', body: input },
  );
  return payload.data;
}


/* ===== 后台维护状态（回收站保留期 / 孤儿自动 GC） ===== */

export type OrphanGcMode = 'off' | 'observe' | 'apply';

export interface MaintenanceStatusSnapshot {
  trash: {
    retentionDays: number;
    configRetentionDays: number;
    overrideRetentionDays?: number;
    lastRun?: {
      at: string; retentionDays: number; purged: number; objectsDeleted: number;
      skipped: number; batches: number; cutoff?: string;
    };
  };
  orphanGc: {
    mode: OrphanGcMode;
    configMode: OrphanGcMode;
    overrideMode?: OrphanGcMode;
    intervalMs: number;
    allowPrefixes: string[];
    minAgeMs: number;
    maxDeletePerRun: number;
    maxDeletePerTenant: number;
    tenantAllowlist: string[];
    alertThreshold: number;
    lastRun?: {
      at: string; mode: OrphanGcMode; objectTotal: number; referenced: number;
      orphanCount: number; eligibleCount: number; deletedCount: number; alert: boolean;
      skipped: Record<string, number>;
    };
  };
}

export interface MaintenanceSettingsUpdate {
  orphanGcMode?: OrphanGcMode | null;
  trashRetentionDays?: number | null;
}

export interface OrphanGcRunResult {
  enabled: boolean;
  mode: OrphanGcMode;
  objectTotal: number;
  referenced: number;
  orphanCount: number;
  eligibleCount: number;
  deletedCount: number;
  deletedKeys: string[];
  alert: boolean;
  sample: string[];
  skipped: Record<string, number>;
}

export async function fetchStorageMaintenance(signal?: AbortSignal): Promise<MaintenanceStatusSnapshot> {
  const payload = await request<{ data: MaintenanceStatusSnapshot }>(
    GATEWAY_URL,
    '/v1/admin/storage/maintenance',
    { signal },
  );
  return payload.data;
}

/** 修改存储维护开关（二次确认由调用方对话框承担，请求固定携带 confirm: true）。 */
export async function updateStorageMaintenanceSettings(
  update: MaintenanceSettingsUpdate,
): Promise<MaintenanceStatusSnapshot> {
  const payload = await request<{ data: MaintenanceStatusSnapshot }>(
    GATEWAY_URL,
    '/v1/admin/storage/maintenance/settings',
    { method: 'PUT', body: { ...update, confirm: true } },
  );
  return payload.data;
}

/** 清除控制台覆盖值，回落到环境变量/默认配置。 */
export async function resetStorageMaintenanceSettings(): Promise<MaintenanceStatusSnapshot> {
  const payload = await request<{ data: MaintenanceStatusSnapshot }>(
    GATEWAY_URL,
    '/v1/admin/storage/maintenance/settings',
    { method: 'DELETE', body: { confirm: true } },
  );
  return payload.data;
}

/** 立即按当前生效模式运行一次孤儿 GC（apply 模式由调用方二次确认后传 confirm: true）。 */
export async function runStorageOrphanGc(confirm = false): Promise<OrphanGcRunResult> {
  const payload = await request<{ data: OrphanGcRunResult }>(
    GATEWAY_URL,
    '/v1/admin/storage/maintenance/orphan-gc/run',
    { method: 'POST', body: { confirm } },
  );
  return payload.data;
}
