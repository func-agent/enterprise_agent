/**
 * 后台维护任务（回收站保留期清理 / 对象存储孤儿 GC）的状态快照。
 *
 * 三个用途：
 *  - `GET /healthz` 暴露**无配置细节**的最近运行摘要（存活探针免鉴权）；
 *  - `GET /v1/admin/storage/maintenance` 与审计页面板返回完整配置 + 最近运行（仅平台管理员）；
 *  - `GET /v1/admin/metrics` 暴露回收站/孤儿 GC 的模式、最近运行与进程内累计计数。
 *
 * 进程内内存记录（重启归零）—— 是运维可观测性，不是持久审计；审计事件仍由各任务单独写入。
 * 管理员在控制台修改的开关（回收站保留期 / 孤儿 GC 模式）经 `runtime_settings` 持久化，
 * 启动时由 `loadMaintenanceOverrides(store)` 装载，并在每次后台任务/管理读取时
 * 通过 `refreshMaintenanceOverrides(store)` 按需刷新（多副本无需重启即可看到控制台变更）。
 */
import { config } from '@eap/platform-core';

export type OrphanGcMode = 'off' | 'observe' | 'apply';

export const RUNTIME_SETTING_ORPHAN_GC_MODE = 'storage.orphan_gc_mode';
export const RUNTIME_SETTING_TRASH_RETENTION_DAYS = 'library.trash_retention_days';
/** 回收站保留期上限（10 年），防止误填天文数字导致清理永不生效。 */
export const TRASH_RETENTION_MAX_DAYS = 3650;

export interface MaintenanceOverrides {
  orphanGcMode?: OrphanGcMode;
  trashRetentionDays?: number;
}

export interface TrashMaintenanceRun {
  at: string;
  retentionDays: number;
  purged: number;
  objectsDeleted: number;
  skipped: number;
  batches: number;
  cutoff?: string;
}

export interface OrphanGcSkipped {
  prefix: number;
  missingAge: number;
  tooNew: number;
  referenced: number;
  limit: number;
  tenantPolicy: number;
  perTenantLimit: number;
}

export interface OrphanGcRun {
  at: string;
  mode: OrphanGcMode;
  objectTotal: number;
  referenced: number;
  orphanCount: number;
  eligibleCount: number;
  deletedCount: number;
  alert: boolean;
  skipped: OrphanGcSkipped;
}

export interface MaintenanceStatusSnapshot {
  trash: {
    /** 生效的保留期（0 = 关闭） */
    retentionDays: number;
    /** 环境变量/默认配置值 */
    configRetentionDays: number;
    /** 控制台覆盖值（未覆盖时缺省） */
    overrideRetentionDays?: number;
    lastRun?: TrashMaintenanceRun;
  };
  orphanGc: {
    /** 生效的 GC 模式 */
    mode: OrphanGcMode;
    /** 环境变量/默认配置值 */
    configMode: OrphanGcMode;
    /** 控制台覆盖值（未覆盖时缺省） */
    overrideMode?: OrphanGcMode;
    intervalMs: number;
    allowPrefixes: string[];
    minAgeMs: number;
    maxDeletePerRun: number;
    maxDeletePerTenant: number;
    tenantAllowlist: string[];
    alertThreshold: number;
    lastRun?: OrphanGcRun;
  };
}

export interface MaintenanceCounters {
  trash: {
    runsTotal: number;
    purgedTotal: number;
    objectsDeletedTotal: number;
  };
  orphanGc: {
    runsByMode: Record<OrphanGcMode, number>;
    deletedTotal: number;
  };
}

let trashLastRun: TrashMaintenanceRun | undefined;
let orphanGcLastRun: OrphanGcRun | undefined;
let overrides: MaintenanceOverrides = {};
let lastOverridesLoadedAt = 0;
let trashRunsTotal = 0;
let trashPurgedTotal = 0;
let trashObjectsDeletedTotal = 0;
const orphanGcRunsByMode: Record<OrphanGcMode, number> = { off: 0, observe: 0, apply: 0 };
let orphanGcDeletedTotal = 0;

export function parseOrphanGcMode(value: unknown): OrphanGcMode | undefined {
  return value === 'off' || value === 'observe' || value === 'apply' ? value : undefined;
}

export function parseTrashRetentionDays(value: unknown): number | undefined {
  const n = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;
  if (!Number.isInteger(n) || n < 0 || n > TRASH_RETENTION_MAX_DAYS) return undefined;
  return n;
}

export function recordTrashRun(run: TrashMaintenanceRun): void {
  trashLastRun = run;
  trashRunsTotal += 1;
  trashPurgedTotal += run.purged;
  trashObjectsDeletedTotal += run.objectsDeleted;
}

export function recordOrphanGcRun(run: OrphanGcRun): void {
  orphanGcLastRun = run;
  orphanGcRunsByMode[run.mode] += 1;
  orphanGcDeletedTotal += run.deletedCount;
}

export function getEffectiveOrphanGcMode(): OrphanGcMode {
  return overrides.orphanGcMode ?? config.objectStore.orphanGcMode;
}

export function getEffectiveTrashRetentionDays(): number {
  return overrides.trashRetentionDays ?? config.library.trashRetentionDays;
}

export function getMaintenanceOverrides(): MaintenanceOverrides {
  return { ...overrides };
}

/** 启动时从 `runtime_settings` 装载控制台覆盖值（非法值忽略，回落到环境配置）。 */
type MaintenanceOverrideStore = {
  getRuntimeSetting?(key: string): Promise<string | undefined>;
  listRuntimeSettings?(): Promise<Record<string, string>>;
};

/**
 * 供后台任务 / 管理读取使用的刷新入口（多副本一致性）：
 * `runtime_settings` 是唯一真相；每个副本不能只在启动读一次，否则控制台修改后
 * 其它副本仍按旧模式运行。默认 10s TTL 缓存（避免 /healthz 高频探测打库），
 * 后台任务与显式管理操作传 `{ force: true }` 直接读库。
 */
export async function refreshMaintenanceOverrides(
  store: MaintenanceOverrideStore,
  options: { maxAgeMs?: number; force?: boolean } = {},
): Promise<MaintenanceOverrides> {
  if (typeof store.listRuntimeSettings !== 'function' && typeof store.getRuntimeSetting !== 'function') {
    return { ...overrides };
  }
  const maxAgeMs = options.maxAgeMs ?? 10_000;
  if (!options.force && lastOverridesLoadedAt > 0 && Date.now() - lastOverridesLoadedAt < maxAgeMs) {
    return { ...overrides };
  }
  return loadMaintenanceOverrides(store);
}

export async function loadMaintenanceOverrides(
  store: MaintenanceOverrideStore,
): Promise<MaintenanceOverrides> {
  let values: Record<string, string> = {};
  if (typeof store.listRuntimeSettings === 'function') {
    values = await store.listRuntimeSettings();
  } else if (typeof store.getRuntimeSetting === 'function') {
    const modeRaw = await store.getRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE);
    const daysRaw = await store.getRuntimeSetting(RUNTIME_SETTING_TRASH_RETENTION_DAYS);
    if (modeRaw !== undefined) values[RUNTIME_SETTING_ORPHAN_GC_MODE] = modeRaw;
    if (daysRaw !== undefined) values[RUNTIME_SETTING_TRASH_RETENTION_DAYS] = daysRaw;
  }
  const next: MaintenanceOverrides = {};
  const mode = parseOrphanGcMode(values[RUNTIME_SETTING_ORPHAN_GC_MODE]);
  if (mode !== undefined) next.orphanGcMode = mode;
  const days = parseTrashRetentionDays(values[RUNTIME_SETTING_TRASH_RETENTION_DAYS]);
  if (days !== undefined) next.trashRetentionDays = days;
  overrides = next;
  lastOverridesLoadedAt = Date.now();
  return { ...overrides };
}

export function getMaintenanceStatus(): MaintenanceStatusSnapshot {
  const effectiveMode = getEffectiveOrphanGcMode();
  const effectiveRetentionDays = getEffectiveTrashRetentionDays();
  return {
    trash: {
      retentionDays: effectiveRetentionDays,
      configRetentionDays: config.library.trashRetentionDays,
      ...(overrides.trashRetentionDays !== undefined ? { overrideRetentionDays: overrides.trashRetentionDays } : {}),
      ...(trashLastRun ? { lastRun: trashLastRun } : {}),
    },
    orphanGc: {
      mode: effectiveMode,
      configMode: config.objectStore.orphanGcMode,
      ...(overrides.orphanGcMode !== undefined ? { overrideMode: overrides.orphanGcMode } : {}),
      intervalMs: config.objectStore.orphanGcIntervalMs,
      allowPrefixes: [...config.objectStore.orphanGcAllowPrefixes],
      minAgeMs: config.objectStore.orphanGcMinAgeMs,
      maxDeletePerRun: config.objectStore.orphanGcMaxDeletePerRun,
      maxDeletePerTenant: config.objectStore.orphanGcMaxDeletePerTenant,
      tenantAllowlist: [...config.objectStore.orphanGcTenantAllowlist],
      alertThreshold: config.objectStore.orphanGcAlertThreshold,
      ...(orphanGcLastRun ? { lastRun: orphanGcLastRun } : {}),
    },
  };
}

export function getMaintenanceCounters(): MaintenanceCounters {
  return {
    trash: {
      runsTotal: trashRunsTotal,
      purgedTotal: trashPurgedTotal,
      objectsDeletedTotal: trashObjectsDeletedTotal,
    },
    orphanGc: {
      runsByMode: { ...orphanGcRunsByMode },
      deletedTotal: orphanGcDeletedTotal,
    },
  };
}

/** 测试用：清空内存状态（含控制台覆盖与累计计数）。 */
export function resetMaintenanceStatus(): void {
  trashLastRun = undefined;
  orphanGcLastRun = undefined;
  overrides = {};
  lastOverridesLoadedAt = 0;
  trashRunsTotal = 0;
  trashPurgedTotal = 0;
  trashObjectsDeletedTotal = 0;
  orphanGcRunsByMode.off = 0;
  orphanGcRunsByMode.observe = 0;
  orphanGcRunsByMode.apply = 0;
  orphanGcDeletedTotal = 0;
}

/** `/healthz` 用的脱敏摘要（不含白名单/租户列表等配置细节）。 */
export function getMaintenanceHealthSummary(): Record<string, unknown> {
  const status = getMaintenanceStatus();
  return {
    trashRetentionDays: status.trash.retentionDays,
    trashLastRun: status.trash.lastRun
      ? {
        at: status.trash.lastRun.at,
        purged: status.trash.lastRun.purged,
        objectsDeleted: status.trash.lastRun.objectsDeleted,
        skipped: status.trash.lastRun.skipped,
      }
      : null,
    orphanGc: {
      mode: status.orphanGc.mode,
      lastRun: status.orphanGc.lastRun
        ? {
          at: status.orphanGc.lastRun.at,
          mode: status.orphanGc.lastRun.mode,
          orphanCount: status.orphanGc.lastRun.orphanCount,
          deletedCount: status.orphanGc.lastRun.deletedCount,
          alert: status.orphanGc.lastRun.alert,
        }
        : null,
    },
  };
}
