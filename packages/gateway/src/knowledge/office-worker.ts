/**
 * Office 解析 worker 线程入口（构建后 dist/knowledge/office-worker.js）。
 * 常驻 worker 通过消息接收任务，避免每次上传都创建/销毁线程。
 */
import { parentPort, threadId } from 'node:worker_threads';
import { parseOfficeFile, OfficeParseError } from './office.js';
import type { ParseLimits } from './pdf.js';

interface WorkerTask {
  id: number;
  buf: Uint8Array;
  limits: ParseLimits;
  fileName: string;
}

parentPort?.on('message', (task: WorkerTask) => {
  try {
    const parsed = parseOfficeFile(Buffer.from(task.buf), task.limits, task.fileName);
    parentPort?.postMessage({
      id: task.id,
      ok: true,
      threadId,
      sourceType: parsed.sourceType,
      sourceMime: parsed.sourceMime,
      document: parsed.document,
    });
  } catch (err) {
    if (err instanceof OfficeParseError) {
      parentPort?.postMessage({ id: task.id, ok: false, code: err.code, status: err.status, message: err.message });
    } else {
      parentPort?.postMessage({
        id: task.id,
        ok: false,
        code: 'office_parse_failed',
        status: 422,
        message: `Office 解析失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
});
