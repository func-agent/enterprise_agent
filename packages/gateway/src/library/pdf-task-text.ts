/**
 * 资料 PDF 加入工作任务的文本抽取服务（带 LRU 缓存与并发上限）。
 *
 * 为什么需要它：`GET /v1/library/items/:id/task-context` 若每次调用都现场解析 PDF，
 * 大 PDF 重复点击/多用户并发会反复消耗 CPU（解析上限 20MB / 500 页 / 120s）。
 * 这里做三件事：
 *   1. 按对象存储 key（内容版本唯一）缓存抽取文本，命中直接返回；
 *   2. 限制并发解析数（默认 2），排队上限默认 8，超过抛 `PdfTaskBusyError`（路由映射 429）；
 *   3. 空文本层（扫描件）抛 `PdfTaskTextError('pdf_no_text_layer')`，不缓存空结果。
 */
import { config } from '@eap/platform-core';
import { parsePdfWithFallback } from '../knowledge/parsers.js';

export class PdfTaskBusyError extends Error {
  constructor() {
    super('PDF 解析繁忙，请稍后重试');
    this.name = 'PdfTaskBusyError';
  }
}

export class PdfTaskTextError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PdfTaskTextError';
  }
}

type ParseFn = (buf: Buffer) => Promise<string>;

/** 默认解析实现：与知识库共用 parsePdfWithFallback（本地/外部解析器 + 超时配置）。 */
async function defaultParsePdfText(buf: Buffer): Promise<string> {
  const parsed = await parsePdfWithFallback(
    buf,
    {
      maxBytes: config.knowledge.maxPdfBytes,
      maxPages: config.knowledge.maxPdfPages,
      maxChars: config.knowledge.maxPdfChars,
      maxChunks: config.knowledge.maxChunks,
    },
    {
      defaultParser: config.knowledge.parser,
      doclingUrl: config.knowledge.doclingUrl,
      mineruUrl: config.knowledge.mineruUrl,
      timeoutMs: config.knowledge.parserTimeoutMs,
    },
  );
  const text = (parsed.markdown ?? '').trim() || parsed.elements.map((element) => element.text).join('\n').trim();
  if (!text) {
    throw new PdfTaskTextError('pdf_no_text_layer', 'PDF 未解析出文本层（可能是扫描件），请先在知识库上传审批后使用 OCR 解析');
  }
  return text;
}

export interface PdfTaskTextServiceOptions {
  maxEntries?: number;
  ttlMs?: number;
  maxChars?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  now?: () => number;
  parse?: ParseFn;
}

export class PdfTaskTextService {
  private readonly cache = new Map<string, { text: string; expiresAt: number }>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly maxChars: number;
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private readonly now: () => number;
  private readonly parse: ParseFn;
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(options: PdfTaskTextServiceOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 16);
    this.ttlMs = Math.max(0, options.ttlMs ?? 5 * 60 * 1000);
    this.maxChars = Math.max(1, options.maxChars ?? 500_000);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.maxQueue = Math.max(0, options.maxQueue ?? 8);
    this.now = options.now ?? (() => Date.now());
    this.parse = options.parse ?? defaultParsePdfText;
  }

  async extract(objectKey: string, buf: Buffer): Promise<string> {
    const cached = this.readCache(objectKey);
    if (cached !== undefined) return cached;
    await this.acquire();
    try {
      // 等待期间可能已被前一个并发请求填充缓存。
      const again = this.readCache(objectKey);
      if (again !== undefined) return again;
      const text = await this.parse(buf);
      const clipped = text.slice(0, this.maxChars);
      this.cache.set(objectKey, { text: clipped, expiresAt: this.now() + this.ttlMs });
      while (this.cache.size > this.maxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
      return clipped;
    } finally {
      this.release();
    }
  }

  private readCache(objectKey: string): string | undefined {
    const entry = this.cache.get(objectKey);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(objectKey);
      return undefined;
    }
    // LRU：命中后移到队尾。
    this.cache.delete(objectKey);
    this.cache.set(objectKey, entry);
    return entry.text;
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return;
    }
    if (this.queue.length >= this.maxQueue) throw new PdfTaskBusyError();
    await new Promise<void>((resolve) => this.queue.push(resolve));
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

/** 进程级单例：路由与后续复用共享同一份缓存与并发闸门。 */
export const pdfTaskTextService = new PdfTaskTextService();
