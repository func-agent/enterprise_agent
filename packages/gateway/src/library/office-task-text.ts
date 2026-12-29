/**
 * 资料空间 Office（Word / Excel / PPT）加入工作任务与只读预览的文本抽取服务。
 *
 * 与 pdf-task-text.ts 同构：
 *   1. 按对象存储 key 缓存抽取文本与结构化分页预览（内容版本唯一）；
 *   2. 限制并发解析数（默认 2）与排队上限（默认 8），超过抛 OfficeTaskTextBusyError（429）；
 *   3. 解析失败按网关统一错误码返回（如 office_encrypted / office_no_text），不缓存失败结果。
 */
import { config } from '@eap/platform-core';
import { elementsToMarkdown } from '../knowledge/pdf.js';
import { parseOfficeFile, type OfficeSourceType } from '../knowledge/office.js';

export class OfficeTaskTextBusyError extends Error {
  constructor() {
    super('Office 解析繁忙，请稍后重试');
    this.name = 'OfficeTaskTextBusyError';
  }
}

export interface OfficePreviewPage {
  pageNo: number;
  markdown: string;
  headings: string[];
}

export interface OfficePreview {
  sourceType: OfficeSourceType;
  pageCount: number;
  pages: OfficePreviewPage[];
}

export interface OfficeExtractedDocument {
  text: string;
  preview: OfficePreview;
}

type ParseFn = (buf: Buffer, fileName: string) => OfficeExtractedDocument;

/** 默认解析实现：与知识库共用 parseOfficeFile 与同一组限额，并按页生成结构化 Markdown。 */
function defaultParseOffice(buf: Buffer, fileName: string): OfficeExtractedDocument {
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
  const pageCount = Math.max(1, parsed.document.pageCount);
  const pages: OfficePreviewPage[] = [];
  for (let pageNo = 1; pageNo <= pageCount; pageNo += 1) {
    const elements = parsed.document.elements.filter((element) => element.page === pageNo);
    pages.push({
      pageNo,
      markdown: elementsToMarkdown(elements),
      headings: elements.filter((element) => element.type === 'heading').map((element) => element.text),
    });
  }
  const text = (parsed.document.markdown ?? '').trim()
    || pages.map((page) => page.markdown).join('\n\n').trim();
  return {
    text,
    preview: { sourceType: parsed.sourceType, pageCount, pages },
  };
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
  private readonly cache = new Map<string, { doc: OfficeExtractedDocument; expiresAt: number }>();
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
    this.parse = options.parse ?? defaultParseOffice;
  }

  /** 只要纯文本（正文搜索 / 加入工作任务等）。 */
  async extract(objectKey: string, buf: Buffer, fileName: string): Promise<string> {
    return (await this.extractWithPreview(objectKey, buf, fileName)).text;
  }

  /** 同时返回文本与按页（工作表/幻灯片）结构化预览。 */
  async extractWithPreview(objectKey: string, buf: Buffer, fileName: string): Promise<OfficeExtractedDocument> {
    const cached = this.readCache(objectKey);
    if (cached !== undefined) return cached;
    await this.acquire();
    try {
      const again = this.readCache(objectKey);
      if (again !== undefined) return again;
      const parsed = this.parse(buf, fileName);
      const doc: OfficeExtractedDocument = {
        text: parsed.text.slice(0, this.maxChars),
        preview: parsed.preview,
      };
      this.cache.set(objectKey, { doc, expiresAt: this.now() + this.ttlMs });
      while (this.cache.size > this.maxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
      return doc;
    } finally {
      this.release();
    }
  }

  private readCache(objectKey: string): OfficeExtractedDocument | undefined {
    const entry = this.cache.get(objectKey);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(objectKey);
      return undefined;
    }
    this.cache.delete(objectKey);
    this.cache.set(objectKey, entry);
    return entry.doc;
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
