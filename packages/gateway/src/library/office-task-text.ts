/**
 * 资料空间 Office（Word / Excel / PPT）加入工作任务与只读预览的文本抽取服务。
 *
 * 与 pdf-task-text.ts 同构：
 *   1. 按对象存储 key 缓存抽取文本（内容版本唯一）；
 *   2. 限制并发解析数（默认 2）与排队上限（默认 8），超过抛 OfficeTaskTextBusyError（429）；
 *   3. 解析失败按网关统一错误码返回（如 office_encrypted / office_no_text），不缓存失败结果。
 */
import { config } from '@eap/platform-core';
import { parseOfficeFile } from '../knowledge/office.js';

export class OfficeTaskTextBusyError extends Error {
  constructor() {
    super('Office 解析繁忙，请稍后重试');
    this.name = 'OfficeTaskTextBusyError';
  }
}

type ParseFn = (buf: Buffer, fileName: string) => string;

/** 默认解析实现：与知识库共用 parseOfficeFile 与同一组限额。 */
function defaultParseOfficeText(buf: Buffer, fileName: string): string {
  const parsed = parseOfficeFile(
    buf,
    {
      maxBytes: config.knowledge.maxPdfBytes,
      maxPages: config.knowledge.maxPdfPages,
      maxChars: config.knowledge.maxPdfChars,
      maxChunks: config.knowledge.maxChunks,
    },
    fileName,
  );
  const text = (parsed.document.markdown ?? '').trim()
    || parsed.document.elements.map((element) => element.text).join('\n').trim();
  return text;
}

export interface OfficeTaskTextServiceOptions {
  maxEntries?: number;
  ttlMs?: number;
  maxChars?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  now?: () => number;
  parse?: ParseFn;
}

export class OfficeTaskTextService {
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

  constructor(options: OfficeTaskTextServiceOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 16);
    this.ttlMs = Math.max(0, options.ttlMs ?? 5 * 60 * 1000);
    this.maxChars = Math.max(1, options.maxChars ?? 500_000);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.maxQueue = Math.max(0, options.maxQueue ?? 8);
    this.now = options.now ?? (() => Date.now());
    this.parse = options.parse ?? defaultParseOfficeText;
  }

  async extract(objectKey: string, buf: Buffer, fileName: string): Promise<string> {
    const cached = this.readCache(objectKey);
    if (cached !== undefined) return cached;
    await this.acquire();
    try {
      const again = this.readCache(objectKey);
      if (again !== undefined) return again;
      const text = this.parse(buf, fileName);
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
    this.cache.delete(objectKey);
    this.cache.set(objectKey, entry);
    return entry.text;
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return;
    }
    if (this.queue.length >= this.maxQueue) throw new OfficeTaskTextBusyError();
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
export const officeTaskTextService = new OfficeTaskTextService();
