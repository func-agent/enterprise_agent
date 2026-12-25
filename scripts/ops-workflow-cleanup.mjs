#!/usr/bin/env node
/**
 * 工作流运行环境巡检 / 清理（本地运维脚本，默认 **dry-run**）。
 *
 * 解决两类反复踩到的问题（2026-12-24 验收时实测）：
 *   ① Temporal 里残留的 **孤儿 schedule**（触发器记录已删除/停用，但 schedule 还在按 cron 触发）；
 *   ② Redis 里的**过期并发租约键**（`eap:wf:concurrent:*`）—— 在途运行被终止/进程崩溃后残留，
 *      导致新建运行被 429 too_many_running_runs 挡住。
 *
 * 用法：
 *   node scripts/ops-workflow-cleanup.mjs            # 只检查并打印（默认）
 *   node scripts/ops-workflow-cleanup.mjs --apply    # 执行清理
 *
 * 安全口径：Redis 并发键只有在「数据库里没有任何非终态运行」且显式 `--apply` 时才清空；
 * 只要还有 queued / running / waiting_approval 运行，就只报告、不动它。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { Client as PgClient } from 'pg';
import { createClient as createRedisClient } from 'redis';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APPLY = process.argv.includes('--apply');

function env() {
  try {
    const raw = readFileSync(resolve(ROOT, '.env'), 'utf8');
    return Object.fromEntries(
      raw
        .split('\n')
        .filter((line) => line.includes('=') && !line.trim().startsWith('#'))
        .map((line) => {
          const i = line.indexOf('=');
          return [line.slice(0, i).trim(), line.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
        }),
    );
  } catch {
    return {};
  }
}
const ENV = { ...process.env, ...env() };

async function main() {
  const address = ENV.TEMPORAL_ADDRESS || '127.0.0.1:7233';
  const pgUrl = ENV.POSTGRES_URL;
  const redisUrl = ENV.REDIS_URL;
  if (!pgUrl) throw new Error('缺少 POSTGRES_URL（请确认 .env 或环境变量）');
  if (!redisUrl) throw new Error('缺少 REDIS_URL（请确认 .env 或环境变量）');

  const pg = new PgClient({ connectionString: pgUrl });
  await pg.connect();
  const activeRuns = Number((await pg.query(
    "SELECT count(*)::int AS n FROM workflow_runs WHERE status IN ('queued','running','waiting_approval')",
  )).rows[0].n);
  const triggers = (await pg.query('SELECT id, enabled, kind FROM workflow_triggers')).rows;

  const conn = await Connection.connect({ address });
  const temporal = new Client({ connection: conn, namespace: ENV.TEMPORAL_NAMESPACE || 'default' });
  const staleSchedules = [];
  let scheduleCount = 0;
  for await (const schedule of temporal.schedule.list()) {
    scheduleCount += 1;
    try {
      const description = await temporal.schedule.getHandle(schedule.scheduleId).describe();
      const action = description.schedule?.action;
      const workflowId = action && action.type === 'startWorkflow' ? action.workflow?.workflowId ?? '' : '';
      const triggerId = /^eap-trigger-(.+)$/.exec(workflowId)?.[1];
      const row = triggerId ? triggers.find((t) => t.id === triggerId) : undefined;
      if (!row || !row.enabled || row.kind !== 'schedule') {
        staleSchedules.push({ scheduleId: schedule.scheduleId, triggerId: triggerId ?? '(unknown)', reason: !row ? '触发器记录不存在' : !row.enabled ? '触发器已停用' : '不是定时触发器' });
      }
    } catch (err) {
      staleSchedules.push({ scheduleId: schedule.scheduleId, triggerId: '(unreadable)', reason: String(err).slice(0, 80) });
    }
  }

  const redis = createRedisClient({ url: redisUrl });
  await redis.connect();
  const keys = await redis.keys('eap:wf:concurrent:*');
  const runKeys = keys.filter((key) => key.includes(':run:'));
  const activeRunIds = new Set((await pg.query(
    "SELECT id FROM workflow_runs WHERE status IN ('queued','running','waiting_approval')",
  )).rows.map((row) => String(row.id)));
  const orphanRunKeys = runKeys.filter((key) => !activeRunIds.has(key.split(':').pop() ?? ''));

  console.log(`Temporal schedules: ${scheduleCount} 个，其中孤儿/失效 ${staleSchedules.length} 个`);
  for (const item of staleSchedules) console.log(`  - ${item.scheduleId}（触发器 ${item.triggerId}：${item.reason}）`);
  console.log(`数据库非终态运行: ${activeRuns} 个`);
  console.log(`Redis 并发键: ${keys.length} 个（其中 run 键 ${runKeys.length} 个、疑似过期 ${orphanRunKeys.length} 个）`);

  if (!APPLY) {
    console.log('dry-run 结束（未做任何修改）。加 --apply 才执行清理。');
  } else {
    for (const item of staleSchedules) {
      await temporal.schedule.getHandle(item.scheduleId).delete().catch((err) => console.warn(`删除 schedule ${item.scheduleId} 失败：${String(err).slice(0, 100)}`));
    }
    if (staleSchedules.length) console.log(`已删除 ${staleSchedules.length} 个失效 schedule`);
    // 并发键只有在「完全没有非终态运行」时才整体清空 —— 否则可能误删在途运行的租约。
    if (keys.length && activeRuns === 0) {
      await redis.del(keys);
      console.log(`已清空 ${keys.length} 个 Redis 并发键（当前无在途运行）`);
    } else if (keys.length) {
      console.log('仍有非终态运行：保留 Redis 并发键（仅 dry-run 报告，未清）');
    }
  }
  await redis.quit();
  await conn.close();
  await pg.end();
}

main().catch((err) => {
  console.error('工作流环境巡检失败：', err instanceof Error ? err.message : err);
  process.exit(1);
});
