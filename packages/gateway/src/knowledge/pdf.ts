/**
 * PDF 解析（P0：原生文本层基线）—— 见 docs/knowledge-pdf-design.md v2.1。
 *
 * 定位：只服务「干净的原生文本 PDF」。输出统一的结构化文档（元素列表 + Markdown），
 * 供分块器（chunk.ts）做结构感知的父子分块。扫描件 / 加密 / 损坏 / 超限等
 * 在解析阶段就以**明确错误码**失败，绝不静默入一个空壳文档。
 *
 * 后续 P1 的外部 VLM 解析器（Docling / MinerU）适配器复用同一份 ParsedDocument 结构。
 */
import { createHash } from 'node:crypto';
import { extractText, getDocumentProxy } from 'unpdf';

export type PdfErrorCode =
  | 'not_pdf'
  | 'pdf_too_large'
  | 'pdf_too_many_pages'
  | 'pdf_encrypted'
  | 'pdf_no_text_layer'
  | 'pdf_too_long'
  | 'pdf_parse_failed';

export class PdfParseError extends Error {
  constructor(
    readonly code: PdfErrorCode,
    message: string,
    readonly status = 422,
  ) {
    super(message);
    this.name = 'PdfParseError';
  }
}

export interface ParsedElement {
  type: 'heading' | 'paragraph' | 'table' | 'caption' | 'list' | 'other';
  page: number;
  text: string;
  level?: number;
}

export interface ParsedDocument {
  parser: string;
  parserVersion: string;
  pageCount: number;
  markdown: string;
  elements: ParsedElement[];
  warnings: string[];
  quality: 'ok' | 'low';
  charCount: number;
}

export interface ParseLimits {
  maxBytes: number;
  maxPages: number;
  maxChars: number;
  maxChunks: number;
}

/** 纯数字页码行 / 「第 N 页」「- N -」之类 */
const PAGE_NUMBER_LINE = /^(?:[-—–\s]*\d{1,4}[-—–\s]*|第\s*\d+\s*页(?:\s*[/，,]?\s*共\s*\d+\s*页)?)$/;

/** 中文 / 数字标题模式 → 标题级别 */
export function headingLevel(line: string): number | undefined {
  const text = line.trim();
  if (!text || text.length > 50) return undefined;
  if (/^第[一二三四五六七八九十百千零〇0-9]+[章篇部]/.test(text)) return 1;
  if (/^(?:chapter|part)\s+\d+/i.test(text)) return 1;
  if (/^[一二三四五六七八九十]+、/.test(text)) return 2;
  if (/^(?:article|section)\s+\d+/i.test(text)) return 2;
  if (/^（[一二三四五六七八九十0-9]+）/.test(text)) return 3;
  if (/^\([0-9]+\)\s*/.test(text)) return 3;
  if (/^\d+(?:\.\d+){1,3}\s*\S/.test(text) && text.length <= 40) return 3;
  if (/^[0-9]+[.、]\s*\S/.test(text) && text.length <= 30) return 4;
  return undefined;
}

/** 多列 / 制表符分隔的表格行判定 */
function looksLikeTableRow(line: string): boolean {
  if (line.length < 8) return false;
  const groups = line.trim().split(/\t+| {2,}/).filter((g) => g.length > 0);
  return groups.length >= 2 && groups.length <= 12 && !/^[-—_\s]+$/.test(line);
}

/**
 * 解析 PDF 文本层 → ParsedDocument。
 *
 * @throws PdfParseError 明确错误码；调用方映射为 HTTP 4xx，不产生审批单。
 */
export async function parsePdf(
  buf: Buffer,
  limits: ParseLimits,
): Promise<ParsedDocument> {
  if (buf.length === 0) throw new PdfParseError('not_pdf', '文件为空');
  if (buf.length > limits.maxBytes) {
    throw new PdfParseError('pdf_too_large', `PDF 超过大小上限（${limits.maxBytes} 字节）`, 413);
  }
  // 只信内容魔数：前 1024 字节内出现 %PDF- （允许前导空白/BOM 的宽容写法）
  if (!buf.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
    throw new PdfParseError('not_pdf', '不是有效的 PDF 文件（缺少 %PDF- 文件头）');
  }

  let pages: string[];
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const result = await extractText(pdf, { mergePages: false });
    pages = Array.isArray(result.text) ? result.text.map((t) => String(t ?? '')) : [String(result.text ?? '')];
  } catch (err) {
    const name = String((err as { name?: string })?.name ?? '');
    const message = String((err as { message?: string })?.message ?? err);
    if (/password/i.test(name) || /password|encrypted/i.test(message)) {
      throw new PdfParseError('pdf_encrypted', '该 PDF 已加密（需要密码），无法解析；请先解除密码保护后再上传');
    }
    throw new PdfParseError('pdf_parse_failed', `PDF 解析失败：${message.slice(0, 200)}`);
  }

  const pageCount = pages.length;
  if (pageCount > limits.maxPages) {
    throw new PdfParseError('pdf_too_many_pages', `PDF 页数超过上限（${limits.maxPages} 页）`);
  }

  // 跨页重复行（页眉 / 页脚）识别：规范化后在 >= 2 页出现且长度 <= 40
  const lineFreq = new Map<string, number>();
  for (const page of pages) {
    const seen = new Set<string>();
    for (const raw of page.split(/\r?\n/)) {
      const normalized = raw.trim().replace(/\s+/g, ' ');
      if (!normalized || normalized.length > 40 || PAGE_NUMBER_LINE.test(normalized)) continue;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        lineFreq.set(normalized, (lineFreq.get(normalized) ?? 0) + 1);
      }
    }
  }
  const repeatedHeader = (line: string): boolean => {
    const key = line.trim().replace(/\s+/g, ' ');
    return key.length <= 40 && (lineFreq.get(key) ?? 0) >= Math.max(2, Math.ceil(pageCount / 2));
  };

  const elements: ParsedElement[] = [];
  const warnings = new Set<string>();
  let charCount = 0;

  pages.forEach((pageText, index) => {
    const page = index + 1;
    const rawLines = pageText.split(/\r?\n/);
    const lines = rawLines
      .map((l) => l.replace(/\s+$/, ''))
      .filter((l) => {
        const trimmed = l.trim();
        if (!trimmed) return false;
        if (PAGE_NUMBER_LINE.test(trimmed)) return false;
        if (pageCount >= 2 && repeatedHeader(trimmed)) return false;
        return true;
      });
    charCount += lines.reduce((sum, l) => sum + l.trim().length, 0);

    // 多栏 / 错行风险提示：长短行剧烈交替的页
    if (lines.length >= 6) {
      const short = lines.filter((l) => l.trim().length < 20).length;
      const long = lines.filter((l) => l.trim().length > 40).length;
      if (short / lines.length > 0.4 && long / lines.length > 0.3) warnings.add('multi_column_suspect');
    }

    let paragraphBuf: string[] = [];
    let tableBuf: string[] = [];
    const flushParagraph = () => {
      if (!paragraphBuf.length) return;
      const text = paragraphBuf.join('\n').trim();
      if (text) elements.push({ type: 'paragraph', page, text });
      paragraphBuf = [];
    };
    const flushTable = () => {
      if (!tableBuf.length) return;
      elements.push({ type: 'table', page, text: tableBuf.join('\n') });
      tableBuf = [];
    };
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        flushParagraph();
        flushTable();
        continue;
      }
      if (looksLikeTableRow(raw) && looksLikeTableRow(line)) {
        flushParagraph();
        tableBuf.push(line);
        continue;
      }
      if (tableBuf.length) flushTable();
      const level = headingLevel(line);
      if (level) {
        flushParagraph();
        elements.push({ type: 'heading', page, text: line, level });
        continue;
      }
      paragraphBuf.push(line);
    }
    flushParagraph();
    flushTable();
  });

  if (charCount < 50) {
    throw new PdfParseError(
      'pdf_no_text_layer',
      '未检测到文本层（可能是扫描件或纯图片 PDF），当前不支持 OCR；需要增强解析（VLM/OCR）能力后重试',
    );
  }
  if (charCount > limits.maxChars) {
    throw new PdfParseError('pdf_too_long', `PDF 文本量超过上限（${limits.maxChars} 字符）`);
  }

  const markdown = elementsToMarkdown(elements);
  const quality: ParsedDocument['quality'] = warnings.size > 0 ? 'low' : 'ok';
  return {
    parser: 'local-text',
    parserVersion: 'unpdf@3.1.0+chunker@1',
    pageCount,
    markdown,
    elements,
    warnings: [...warnings],
    quality,
    charCount,
  };
}

/** 元素列表 → 归一化 Markdown（标题带 # 层级；表格保留原行与表头） */
export function elementsToMarkdown(elements: ParsedElement[]): string {
  const out: string[] = [];
  for (const el of elements) {
    if (el.type === 'heading') {
      out.push(`${'#'.repeat(Math.min(6, Math.max(1, el.level ?? 2)))} ${el.text}`);
    } else {
      out.push(el.text);
    }
  }
  return out.join('\n\n');
}

/** 文件摘要（sha256） */
export function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}
