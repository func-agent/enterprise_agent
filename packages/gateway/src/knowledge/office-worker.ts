/**
 * Office 解析 worker 线程入口（构建后 dist/knowledge/office-worker.js）。
 * 通过独立线程解析同步 ZIP/XML，避免大文档阻塞网关请求事件循环。
 */
import { parentPort, workerData, threadId } from 'node:worker_threads';
import { parseOfficeFile, OfficeParseError } from './office.js';
import type { ParseLimits } from './pdf.js';

interface WorkerInput {
  buf: Uint8Array;
  limits: ParseLimits;
  fileName: string;
}

const input = workerData as WorkerInput;
try {
  const parsed = parseOfficeFile(Buffer.from(input.buf), input.limits, input.fileName);
  parentPort?.postMessage({
    ok: true,
    threadId,
    sourceType: parsed.sourceType,
    sourceMime: parsed.sourceMime,
    document: parsed.document,
  });
} catch (err) {
  if (err instanceof OfficeParseError) {
    parentPort?.postMessage({ ok: false, code: err.code, status: err.status, message: err.message });
  } else {
    parentPort?.postMessage({
      ok: false,
      code: 'office_parse_failed',
      status: 422,
      message: `Office 解析失败：${err instanceof Error ? err.message : String(err)}`,
    });
  }
}
