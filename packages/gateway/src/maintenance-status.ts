/**
 * 后台维护任务（回收站保留期清理 / 对象存储孤儿 GC）的状态快照。
 *
 * 两个用途：
 *  - `GET /healthz` 暴露**无配置细节**的最近运行摘要（存活探针免鉴权）；
 *  - `GET /v1/admin/storage/maintenance` 与审计页面板返回完整配置 + 最近运行（仅平台管理员）。
 *
 * 进程内内存记录（重启归零）—— 是运维可观测性，不是持久审计；审计事件仍由各任务单独写入。
 */
import { config } from '@eap/platform-core';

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
  mode: 'off' | 'observe' | 'apply';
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
    retentionDays: number;
    lastRun?: TrashMaintenanceRun;
  };
  orphanGc: {
    mode: 'off' | 'observe' | 'apply';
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

let trashLastRun: TrashMaintenanceRun | undefined;
let orphanGcLastRun: OrphanGcRun | undefined;

export function recordTrashRun(run: TrashMaintenanceRun): void {
  trashLastRun = run;
}

export function recordOrphanGcRun(run: OrphanGcRun): void {
  orphanGcLastRun = run;
}

export function getMaintenanceStatus(): MaintenanceStatusSnapshot {
  return {
    trash: {
      retentionDays: config.library.trashRetentionDays,
      ...(trashLastRun ? { lastRun: trashLastRun } : {}),
    },
    orphanGc: {
      mode: config.objectStore.orphanGcMode,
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

/** 测试用：清空内存状态。 */
export function resetMaintenanceStatus(): void {
  trashLastRun = undefined;
  orphanGcLastRun = undefined;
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
