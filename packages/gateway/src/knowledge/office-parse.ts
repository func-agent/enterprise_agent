/**
 * Office 解析隔离入口：优先在 worker_threads 中执行（不阻塞网关事件循环），
 * 当构建产物缺失（例如未经 build 的纯源码单测环境）时回退同步解析。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { OfficeParseError, parseOfficeFile, type ParsedOfficeFile } from './office.js';
import type { ParsedDocument, ParseLimits } from './pdf.js';

interface WorkerResultOk {
  ok: true;
  threadId: number;
  sourceType: ParsedOfficeFile['sourceType'];
  sourceMime: string;
  document: ParsedDocument;
}
interface WorkerResultErr {
  ok: false;
  code: string;
  status: number;
  message: string;
}

export interface OfficeParseOptions {
  worker?: boolean;
  timeoutMs?: number;
}

/** 解析 worker 脚本路径：优先同目录编译产物，其次仓库内 dist 产物；都没有返回 null。 */
export function resolveOfficeWorkerPath(): string | null {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const sameDir = path.join(dir, 'office-worker.js');
  if (!dir.endsWith(path.join('src', 'knowledge')) && existsSync(sameDir)) return sameDir;
  const distCandidate = path.resolve(process.cwd(), 'packages/gateway/dist/knowledge/office-worker.js');
  return existsSync(distCandidate) && !sameDir.endsWith(path.join('src', 'knowledge', 'office-worker.js')) ? distCandidate : null;
}

function parseInWorker(
  workerPath: string,
  buf: Buffer,
  limits: ParseLimits,
  fileName: string,
  timeoutMs: number,
): Promise<{ parsed: ParsedOfficeFile; threadId: number }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, {
      workerData: { buf: new Uint8Array(buf), limits, fileName },
    });
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new OfficeParseError('office_parse_failed', 'Office 文档解析超时，已终止解析线程')));
    }, Math.max(1, timeoutMs));
    worker.once('message', (message: WorkerResultOk | WorkerResultErr) => {
      finish(() => {
        if (message.ok) {
          resolve({
            threadId: message.threadId,
            parsed: { sourceType: message.sourceType, sourceMime: message.sourceMime, document: message.document },
          });
          return;
        }
        reject(new OfficeParseError(message.code as OfficeParseError['code'], message.message, message.status));
      });
    });
    worker.once('error', (err) => {
      finish(() => reject(new OfficeParseError('office_parse_failed', `Office 解析线程异常：${err.message}`)));
    });
  });
}

export async function parseOfficeFileIsolated(
  buf: Buffer,
  limits: ParseLimits,
  fileName: string,
  options: OfficeParseOptions = {},
): Promise<ParsedOfficeFile & { workerThreadId?: number }> {
  const workerPath = options.worker === false ? null : resolveOfficeWorkerPath();
  if (!workerPath) return parseOfficeFile(buf, limits, fileName);
  const { parsed, threadId } = await parseInWorker(
    workerPath,
    buf,
    limits,
    fileName,
    options.timeoutMs ?? 30_000,
  );
  return { ...parsed, workerThreadId: threadId };
}
