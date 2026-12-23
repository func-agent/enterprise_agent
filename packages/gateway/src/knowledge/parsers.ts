/**
 * PDF 解析器注册表（P1）：local-text（P0 基线）+ Docling / MinerU 外部解析器适配器。
 *
 * 外部解析器统一走 HTTP 契约：`POST <baseUrl>/parse`，请求体为 PDF 二进制
 * （Content-Type: application/pdf），响应为统一的 ParsedDocument JSON
 * （见 docs/knowledge-pdf-design.md 3.1；部署时用薄包装把 Docling Serve / MinerU
 * 的输出转换成该结构即可，亦兼容 { markdown } / { pages: string[] } / docling 风格
 * `{ document: { md_content } }` 的最小映射）。
 *
 * 回退策略：
 *  - 显式选了外部解析器但不可用/失败 → 回退 local-text，并在结果里标
 *    `parser_fallback_local` + `quality='low'`；
 *  - local-text 判定无文本层（扫描件）且配置了外部解析器 → 走外部解析器做 OCR 兜底。
 */
import {
  parsePdf,
  PdfParseError,
  type ParsedDocument,
  type ParsedElement,
  type ParseLimits,
} from './pdf.js';

export interface PdfParserAdapter {
  readonly name: string;
  parse(buf: Buffer, limits: ParseLimits, timeoutMs: number): Promise<ParsedDocument>;
}

export interface ParseDispatchOptions {
  /** 本次上传显式指定的解析器（local / docling / mineru），不填用默认 */
  requested?: string;
  /** 全局默认解析器（配置 KNOWLEDGE_PDF_PARSER） */
  defaultParser: string;
  doclingUrl?: string;
  mineruUrl?: string;
  timeoutMs: number;
}

const VALID_TYPES = new Set(['heading', 'paragraph', 'table', 'caption', 'list', 'other']);

function normalizeElement(raw: unknown, fallbackPage = 1): ParsedElement | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const text = String(obj.text ?? obj.content ?? '').trim();
  if (!text) return undefined;
  const typeRaw = String(obj.type ?? 'paragraph');
  const type = (VALID_TYPES.has(typeRaw) ? typeRaw : 'paragraph') as ParsedElement['type'];
  const page = Number(obj.page ?? fallbackPage);
  const level = Number(obj.level);
  const el: ParsedElement = {
    type,
    page: Number.isFinite(page) && page >= 1 ? Math.trunc(page) : fallbackPage,
    text,
  };
  if (Number.isFinite(level) && level > 0) el.level = Math.trunc(level);
  return el;
}

/** 把外部解析服务的响应归一化为 ParsedDocument（兼容几种常见形态） */
export function normalizeExternalDocument(
  data: unknown,
  parserName: string,
  fallbackVersion: string,
): ParsedDocument {
  if (!data || typeof data !== 'object') {
    throw new PdfParseError('pdf_parse_failed', `外部解析器 ${parserName} 返回了非 JSON 对象`);
  }
  const obj = data as Record<string, unknown>;
  let elements: ParsedElement[] = [];
  let markdown = '';

  if (Array.isArray(obj.elements)) {
    elements = obj.elements
      .map((item, i) => normalizeElement(item, 1))
      .filter((el): el is ParsedElement => Boolean(el));
  }
  if (typeof obj.markdown === 'string') markdown = obj.markdown;
  else if (typeof obj.pages === 'string') markdown = obj.pages;
  else {
    const doc = obj.document as Record<string, unknown> | undefined;
    if (doc && typeof doc.md_content === 'string') markdown = doc.md_content;
  }
  if (!elements.length && Array.isArray(obj.pages)) {
    obj.pages.forEach((pageText, idx) => {
      const text = String(pageText ?? '').trim();
      if (!text) return;
      for (const para of text.split(/\n{2,}/)) {
        const el = normalizeElement({ type: 'paragraph', page: idx + 1, text: para }, idx + 1);
        if (el) elements.push(el);
      }
    });
  }
  if (!elements.length && markdown.trim()) {
    let page = 1;
    for (const block of markdown.split(/\n{2,}/)) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
      if (heading) {
        elements.push({ type: 'heading', page, level: heading[1].length, text: heading[2].trim() });
      } else {
        elements.push({ type: 'paragraph', page, text: trimmed });
      }
      page = Math.min(page + 1, Number(obj.pageCount ?? page) || page);
    }
  }
  if (!elements.length) {
    throw new PdfParseError('pdf_parse_failed', `外部解析器 ${parserName} 没有返回可用文本`);
  }
  const maxPage = elements.reduce((max, el) => Math.max(max, el.page), 1);
  const pageCountRaw = Number(obj.pageCount ?? maxPage);
  const pageCount = Number.isFinite(pageCountRaw) && pageCountRaw >= 1 ? Math.trunc(pageCountRaw) : maxPage;
  const charCount = elements.reduce((sum, el) => sum + el.text.length, 0);
  if (charCount < 50) {
    throw new PdfParseError('pdf_no_text_layer', '外部解析器未提取到有效文本（可能是空白或图片 PDF）');
  }
  if (!markdown.trim()) {
    markdown = elements
      .map((el) =>
        el.type === 'heading'
          ? `${'#'.repeat(Math.min(6, Math.max(1, el.level ?? 2)))} ${el.text}`
          : el.text,
      )
      .join('\n\n');
  }
  const warnings = Array.isArray(obj.warnings)
    ? obj.warnings.map((w) => String(w)).filter(Boolean)
    : [];
  const qualityRaw = String(obj.quality ?? 'ok');
  return {
    parser: parserName,
    parserVersion: String(obj.parserVersion ?? obj.version ?? fallbackVersion),
    pageCount,
    markdown,
    elements,
    warnings,
    quality: qualityRaw === 'low' ? 'low' : 'ok',
    charCount,
  };
}

/** 构造一个 HTTP 外部解析器适配器 */
export function createHttpParser(name: 'docling' | 'mineru', baseUrl: string): PdfParserAdapter {
  const base = baseUrl.replace(/\/+$/, '');
  return {
    name,
    async parse(buf, limits, timeoutMs) {
      let res: Response;
      try {
        res = await fetch(`${base}/parse`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/pdf', 'X-Eap-Parser': name },
          body: buf as unknown as BodyInit,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new PdfParseError(
          'pdf_parse_failed',
          `外部解析器 ${name} 不可用：${String((err as Error)?.message ?? err).slice(0, 160)}`,
        );
      }
      if (!res.ok) {
        throw new PdfParseError('pdf_parse_failed', `外部解析器 ${name} 返回 HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => undefined);
      const parsed = normalizeExternalDocument(data, name, `${name}-external`);
      if (parsed.pageCount > limits.maxPages) {
        throw new PdfParseError('pdf_too_many_pages', `PDF 页数超过上限（${limits.maxPages} 页）`);
      }
      if (parsed.charCount > limits.maxChars) {
        throw new PdfParseError('pdf_too_long', `PDF 文本量超过上限（${limits.maxChars} 字符）`);
      }
      return parsed;
    },
  };
}

function externalParserFor(name: string, opts: ParseDispatchOptions): PdfParserAdapter | undefined {
  if (name === 'docling' && opts.doclingUrl?.trim()) return createHttpParser('docling', opts.doclingUrl.trim());
  if (name === 'mineru' && opts.mineruUrl?.trim()) return createHttpParser('mineru', opts.mineruUrl.trim());
  return undefined;
}

/**
 * 解析 PDF（按配置的解析器链路 + 回退/OCR 兜底）。
 */
export async function parsePdfWithFallback(
  buf: Buffer,
  limits: ParseLimits,
  opts: ParseDispatchOptions,
): Promise<ParsedDocument> {
  const requested = (opts.requested || opts.defaultParser || 'local').trim().toLowerCase();
  let fellBack = false;

  if (requested !== 'local') {
    const ext = externalParserFor(requested, opts);
    if (ext) {
      try {
        return await ext.parse(buf, limits, opts.timeoutMs);
      } catch {
        // 外部解析失败 → 回退本地基线，并标低质量 + warning
        fellBack = true;
      }
    } else {
      fellBack = true;
    }
  }

  try {
    const local = await parsePdf(buf, limits);
    if (!fellBack) return local;
    return {
      ...local,
      warnings: [...local.warnings, 'parser_fallback_local'],
      quality: 'low',
    };
  } catch (err) {
    if (err instanceof PdfParseError && err.code === 'pdf_no_text_layer') {
      // 扫描件/图片 PDF：配置了外部解析器（Docling/MinerU 带 OCR）时用它兜底
      const candidates = [requested, 'docling', 'mineru'].filter((n) => n !== 'local');
      for (const candidate of [...new Set(candidates)]) {
        const ext = externalParserFor(candidate, opts);
        if (!ext) continue;
        try {
          const parsed = await ext.parse(buf, limits, opts.timeoutMs);
          return {
            ...parsed,
            warnings: [...parsed.warnings, 'ocr_via_external_parser'],
          };
        } catch {
          // 继续尝试下一个；全部失败则抛原始的 no_text_layer
        }
      }
    }
    throw err;
  }
}
