/**
 * Office 解析隔离入口：常驻 worker_threads 池（默认上限由配置传入，复用线程、超时终止）。
 * 构建产物缺失（未 build 的纯源码单测环境）时回退同步解析。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { OfficeParseError, parseOfficeFile, type ParsedOfficeFile } from './office.js';
import type { ParsedDocument, ParseLimits } from './pdf.js';

interface WorkerResultOk {
  id: number;
  ok: true;
  threadId: number;
  sourceType: ParsedOfficeFile['sourceType'];
  sourceMime: string;
  document: ParsedDocument;
}
interface WorkerResultErr {
  id: number;
  ok: false;
  code: string;
  status: number;
  message: string;
}

export interface OfficeParseOptions {
  worker?: boolean;
  timeoutMs?: number;
  /** worker 池并发上限（默认 2） */
  maxWorkers?: number;
}

interface PooledWorker {
  worker: Worker;
  busy: boolean;
  pending: Map<number, (message: WorkerResultOk | WorkerResultErr) => void>;
  threadId?: number;
}

interface PoolState {
  path: string;
  maxWorkers: number;
  workers: PooledWorker[];
  waiters: Array<{ resolve: (pw: PooledWorker) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>;
}

const pools = new Map<string, PoolState>();
let taskSeq = 0;

export function resolveOfficeWorkerPath(): string | null {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const sameDir = path.join(dir, 'office-worker.js');
  if (!dir.endsWith(path.join('src', 'knowledge')) && existsSync(sameDir)) return sameDir;
  const distCandidate = path.resolve(process.cwd(), 'packages/gateway/dist/knowledge/office-worker.js');
  return existsSync(distCandidate) ? distCandidate : null;
}

function getPool(workerPath: string, maxWorkers: number): PoolState {
  const key = `${workerPath}#${maxWorkers}`;
  let pool = pools.get(key);
  if (!pool) {
    pool = { path: workerPath, maxWorkers: Math.max(1, Math.trunc(maxWorkers)), workers: [], waiters: [] };
    pools.set(key, pool);
  }
  return pool;
}

function failWorker(pool: PoolState, pw: PooledWorker, error: OfficeParseError): void {
  const idx = pool.workers.indexOf(pw);
  if (idx >= 0) pool.workers.splice(idx, 1);
  pw.busy = false;
  for (const [, rejectFn] of pw.pending) rejectFn(Object.assign(error, { __error: true }) as unknown as WorkerResultErr);
  pw.pending.clear();
  void pw.worker.terminate().catch(() => undefined);
}

function createWorker(pool: PoolState): PooledWorker {
  const worker = new Worker(pool.path);
  worker.unref();
  const pw: PooledWorker = { worker, busy: true, pending: new Map() };
  worker.on('message', (message: WorkerResultOk | WorkerResultErr) => {
    const handler = pw.pending.get(message.id);
    if (!handler) return;
    pw.pending.delete(message.id);
    if (message.ok) pw.threadId = message.threadId;
    handler(message);
  });
  worker.on('error', (err) => {
    failWorker(pool, pw, new OfficeParseError('office_parse_failed', `Office 解析线程异常：${err.message}`));
  });
  worker.on('exit', (code) => {
    if (pw.pending.size > 0 || pool.workers.includes(pw)) {
      failWorker(pool, pw, new OfficeParseError('office_parse_failed', `Office 解析线程退出（code=${code}）`));
    }
  });
  pool.workers.push(pw);
  return pw;
}

function releaseWorker(pool: PoolState, pw: PooledWorker): void {
  const next = pool.waiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve(pw);
    return;
  }
  pw.busy = false;
}

async function acquireWorker(pool: PoolState, timeoutMs: number): Promise<PooledWorker> {
  const idle = pool.workers.find((w) => !w.busy);
  if (idle) {
    idle.busy = true;
    return idle;
  }
  if (pool.workers.length < pool.maxWorkers) return createWorker(pool);
  return new Promise<PooledWorker>((resolve, reject) => {
    const waiter = {
      resolve: (pw: PooledWorker) => { pw.busy = true; resolve(pw); },
      reject,
      timer: setTimeout(() => {
        const index = pool.waiters.indexOf(waiter);
        if (index >= 0) pool.waiters.splice(index, 1);
        reject(new OfficeParseError('office_parse_failed', 'Office 文档解析排队超时'));
      }, Math.max(1, timeoutMs)),
    };
    pool.waiters.push(waiter);
  });
}

async function parseInPool(
  workerPath: string,
  buf: Buffer,
  limits: ParseLimits,
  fileName: string,
  timeoutMs: number,
  maxWorkers: number,
): Promise<{ parsed: ParsedOfficeFile; threadId: number }> {
  const pool = getPool(workerPath, maxWorkers);
  const pw = await acquireWorker(pool, timeoutMs);
  const id = ++taskSeq;
  try {
    const result = await new Promise<WorkerResultOk | WorkerResultErr>((resolve) => {
      const timer = setTimeout(() => {
        pw.pending.delete(id);
        failWorker(pool, pw, new OfficeParseError('office_parse_failed', 'Office 文档解析超时，已终止解析线程'));
        resolve({ id, ok: false, code: 'office_parse_failed', status: 422, message: 'Office 文档解析超时，已终止解析线程' });
      }, Math.max(1, timeoutMs));
      pw.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      pw.worker.postMessage({ id, buf: new Uint8Array(buf), limits, fileName });
    });
    if (!result.ok) {
      throw new OfficeParseError(result.code as OfficeParseError['code'], result.message, result.status);
    }
    return {
      threadId: result.threadId,
      parsed: { sourceType: result.sourceType, sourceMime: result.sourceMime, document: result.document },
    };
  } finally {
    if (pool.workers.includes(pw)) releaseWorker(pool, pw);
  }
}

export async function parseOfficeFileIsolated(
  buf: Buffer,
  limits: ParseLimits,
  fileName: string,
  options: OfficeParseOptions = {},
): Promise<ParsedOfficeFile & { workerThreadId?: number }> {
  const workerPath = options.worker === false ? null : resolveOfficeWorkerPath();
  if (!workerPath) return parseOfficeFile(buf, limits, fileName);
  const { parsed, threadId } = await parseInPool(
    workerPath,
    buf,
    limits,
    fileName,
    options.timeoutMs ?? 30_000,
    options.maxWorkers ?? 2,
  );
  return { ...parsed, workerThreadId: threadId };
}
