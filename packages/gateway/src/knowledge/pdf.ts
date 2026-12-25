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
import { extractTextItems, getDocumentProxy } from 'unpdf';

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
  /** 清洗统计（页眉页脚 / 页码 / 水印 / 目录行各去掉多少行）—— 便于观测清洗是否过度。 */
  removed?: { repeated: number; pageNumbers: number; watermark: number; toc: number };
  /** PDF 书签/大纲提取结果（best-effort；没有大纲时为空）。 */
  outline?: Array<{ title: string; level: number; page: number }>;
}

export interface ParseLimits {
  maxBytes: number;
  maxPages: number;
  maxChars: number;
  maxChunks: number;
}

/** 纯数字页码行 / 「第 N 页」「- N -」「Page 1 of 10」之类 */
const PAGE_NUMBER_LINE = /^(?:[-—–\s]*\d{1,4}[-—–\s]*|第\s*\d+\s*页(?:\s*[/，,]?\s*共\s*\d+\s*页)?|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?)$/i;

/** 目录条目行：标题 + 点线/省略号引导 + 页码（如 `第一章 总则 ........ 3`） */
const TOC_ENTRY_LINE = /^.{1,60}?(?:\.{3,}|…{2,}|·{3,}|-{4,})\s*\d{1,4}$/;
/** 目录标题行（单独出现时去掉） */
const TOC_HEADING_LINE = /^(?:目\s*录|contents|table\s+of\s+contents)$/i;
/** 水印词（**独立成行**且跨页重复才去，避免误删正文里的「机密」二字） */
const WATERMARK_LINE = /^(?:内部资料|仅供内部使用|内部使用|内部传阅|机密|绝密|保密|样本|样稿|水印|confidential|draft|sample|watermark|unclassified|for\s+internal\s+use\s+only)$/i;

/**
 * 表格行（制表符 / 连续空格分列）→ Markdown 表格。
 *
 * 为什么转：检索与生成侧对 Markdown 表格的列语义理解远好于「列之间一串空白」，
 * 而且 `elementsToMarkdown()` 本来就在产 Markdown —— 表格不该是里面唯一的例外。
 * 已经是 Markdown 表格（首行以 `|` 开头）或只有一列的，原样返回。
 */
export function tableToMarkdown(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return '';
  if (lines[0]!.startsWith('|')) return lines.join('\n');
  const rows = lines.map((line) => line.split(/\t+| {2,}/).map((cell) => cell.trim()));
  const width = Math.max(...rows.map((row) => row.length));
  if (width < 2) return lines.join('\n');
  const pad = (row: string[]): string[] => [...row, ...Array.from({ length: width - row.length }, () => '')];
  const cell = (value: string): string => value.replace(/\|/g, '\\|');
  const out: string[] = [];
  out.push(`| ${pad(rows[0]!).map(cell).join(' | ')} |`);
  out.push(`| ${Array.from({ length: width }, () => '---').join(' | ')} |`);
  for (const row of rows.slice(1)) out.push(`| ${pad(row).map(cell).join(' | ')} |`);
  return out.join('\n');
}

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

/**
 * 常见「CJK 部首补充」字形 → 统一汉字。
 *
 * Chromium / Skia 生成的 PDF 有时在 ToUnicode 里把汉字映射到部首区码点
 * （如 `⻚` U+2EDA 而不是 `页` U+9875）：文本层看着像中文，复制/检索却对不上。
 * 康熙部首区（U+2F00–U+2FDF）与兼容汉字区（U+F900–U+FAFF）走标准 NFKC；
 * 部首补充区没有兼容分解，只能按常用字逐个映射。
 */
const CJK_RADICAL_SUPPLEMENT: Record<string, string> = {
  '⻅': '见', '⻉': '贝', '⻋': '车', '⻓': '长', '⻔': '门', '⻘': '青',
  '⻙': '韦', '⻚': '页', '⻛': '风', '⻜': '飞', '⻢': '马', '⻣': '骨',
  '⻤': '鬼', '⻥': '鱼', '⻦': '鸟', '⻧': '卤', '⻨': '麦', '⻩': '黄',
  '⻪': '黾', '⻬': '齐', '⻭': '齿', '⻯': '龙', '⻰': '龙', '⻱': '龟',
  '⻳': '龟', '⻝': '食',
};

/**
 * 归一化 PDF 文本层里的部首 / 兼容码点（对正常汉字是恒等变换）。
 */
export function normalizeExtractedText(text: string): string {
  if (!/[\u2E80-\u2FDF\uF900-\uFAFF]/.test(text)) return text;
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80 && code <= 0x2eff) {
      out += CJK_RADICAL_SUPPLEMENT[ch] ?? ch;
    } else if ((code >= 0x2f00 && code <= 0x2fdf) || (code >= 0xf900 && code <= 0xfaff)) {
      out += ch.normalize('NFKC');
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 按文字项坐标重排一页文本。
 *
 * 为什么不用 `extractText()` 的直出：pdf.js 会把同一行里按坐标排开的单元格直接拼成
 * 一串（`Seniority Days`），表格列信息就丢了。这里按 y 聚行、按 x 间距判断列分隔：
 * 间距超过 1.2 个字宽 ⇒ 插入两个空格（`looksLikeTableRow` 认这个），普通词距 ⇒ 一个空格。
 */
interface TextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
}

/**
 * 双栏排版判定（保守启发式）。
 *
 * 条件：两栏各有 ≥3 行文字、每栏**行文本**平均长度 ≥ 12 字符、两栏之间水平间隙
 * 超过页宽的 8%，且几乎没有文字项横跨中线（≤5%）。表格的单元格通常很短
 * （被「平均行长 ≥ 12」排除），不会误判成双栏。
 *
 * ⚠ 不能用「文本项」平均长度：Chromium / Word 等产出的 PDF 文本项常常是逐词拆分的
 * （每个词 4–8 字符），按项平均会把真实双栏页判成非双栏，随后被表格识别误判成 2 列表格。
 * 所以先按 y 把项聚合成行，再算平均行长。
 */
function detectTwoColumns(items: readonly TextItem[], pageWidth: number): { left: TextItem[]; right: TextItem[] } | null {
  if (!pageWidth || items.length < 8) return null;
  const mid = pageWidth / 2;
  const left: TextItem[] = [];
  const right: TextItem[] = [];
  let crossing = 0;
  for (const item of items) {
    const raw = String(item.str ?? '');
    if (!raw.trim()) continue;
    const center = item.x + (item.width > 0 ? item.width : 0) / 2;
    if (item.x < mid && item.x + (item.width > 0 ? item.width : 0) > mid) crossing += 1;
    if (center < mid) left.push(item);
    else right.push(item);
  }
  const substantive = left.length + right.length;
  if (left.length < 4 || right.length < 4 || substantive === 0) return null;
  if (crossing / substantive > 0.05) return null;
  const groupLines = (side: TextItem[]): string[] => {
    const sorted = [...side].sort((a, b) => b.y - a.y || a.x - b.x);
    const groups: Array<{ y: number; items: TextItem[] }> = [];
    for (const item of sorted) {
      const last = groups[groups.length - 1];
      if (last && Math.abs(last.y - item.y) <= 2) last.items.push(item);
      else groups.push({ y: item.y, items: [item] });
    }
    return groups.map((group) =>
      group.items.sort((a, b) => a.x - b.x).map((item) => item.str.trim()).join(' ').replace(/\s+/g, ' ').trim(),
    ).filter(Boolean);
  };
  const leftTextLines = groupLines(left);
  const rightTextLines = groupLines(right);
  if (leftTextLines.length < 3 || rightTextLines.length < 3) return null;
  const avgLineLen = (lines: string[]): number =>
    lines.reduce((sum, line) => sum + line.length, 0) / Math.max(1, lines.length);
  if (avgLineLen(leftTextLines) < 12 || avgLineLen(rightTextLines) < 12) return null;
  const leftMax = Math.max(...left.map((i) => i.x + Math.max(0, i.width)));
  const rightMin = Math.min(...right.map((i) => i.x));
  if (rightMin - leftMax < pageWidth * 0.08) return null;
  return { left, right };
}

function reconstructPageText(
  items: readonly TextItem[],
): string {
  if (items.length === 0) return '';
  const sorted = [...items].sort((a, b) => (Math.abs(b.y - a.y) > 0.5 ? b.y - a.y : a.x - b.x));
  const lines: Array<{ y: number; items: { str: string; x: number; width: number; fontSize: number }[] }> = [];
  for (const item of sorted) {
    const fontSize = item.fontSize > 0 ? item.fontSize : 10;
    const line = lines.find((candidate) => Math.abs(candidate.y - item.y) <= Math.max(1.5, fontSize * 0.4));
    if (line) {
      line.items.push({ str: item.str, x: item.x, width: item.width, fontSize });
    } else {
      lines.push({ y: item.y, items: [{ str: item.str, x: item.x, width: item.width, fontSize }] });
    }
  }
  const out: string[] = [];
  for (const line of lines) {
    const cells = [...line.items].sort((a, b) => a.x - b.x);
    let text = '';
    let cursorEnd: number | undefined;
    let cursorSize = 10;
    for (const cell of cells) {
      // 先把部首 / 兼容码点归一回统一汉字：否则「第 3 ⻚ / 共 3 ⻚」既删不掉也搜不到
      const raw = normalizeExtractedText(String(cell.str ?? ''));
      const reference = Math.max(cursorSize, cell.fontSize, 6);
      // pdf.js 用「纯空白项 + 超宽 width」来表达大间距（表格列之间就是这样）：
      // 宽度超过一个字宽 ⇒ 当列分隔符（两个空格），否则当普通词间空格。
      if (/^\s+$/.test(raw)) {
        if (cell.width > reference) text += '  ';
        else if (!/\s$/.test(text)) text += ' ';
        cursorEnd = cell.x + (cell.width > 0 ? cell.width : 0);
        cursorSize = cell.fontSize;
        continue;
      }
      if (cursorEnd !== undefined) {
        const gap = cell.x - cursorEnd;
        if (gap > reference * 1.2) text += '  ';
        else if (gap > reference * 0.15 && !/\s$/.test(text) && !/^\s/.test(raw)) text += ' ';
      }
      text += raw;
      cursorEnd = cell.x + (cell.width > 0 ? cell.width : 0);
      cursorSize = cell.fontSize;
    }
    const trimmed = text.replace(/\s+$/, '');
    if (trimmed.trim()) out.push(trimmed);
  }
  return out.join('\n');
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
  let outline: Array<{ title: string; level: number; page: number }> = [];
  let columnPages = new Set<number>();
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const result = await extractTextItems(pdf);
    const items = result.items ?? [];
    pages = [];
    for (let index = 0; index < items.length; index += 1) {
      const pageItems = items[index] ?? [];
      let pageWidth = 0;
      try {
        const pageProxy = await pdf.getPage(index + 1);
        pageWidth = pageProxy.getViewport({ scale: 1 }).width;
      } catch {
        pageWidth = 0;
      }
      const columns = detectTwoColumns(pageItems, pageWidth);
      if (columns) {
        columnPages.add(index + 1);
        pages.push(`${reconstructPageText(columns.left)}\n${reconstructPageText(columns.right)}`);
      } else {
        pages.push(reconstructPageText(pageItems));
      }
    }
    if (pages.length === 0) pages = [''];
    // 书签 / 大纲：best-effort，解析失败不影响主流程
    try {
      const rawOutline = typeof (pdf as { getOutline?: () => Promise<unknown> }).getOutline === 'function'
        ? await (pdf as unknown as { getOutline: () => Promise<unknown[]> }).getOutline()
        : [];
      const resolveDestPage = async (dest: unknown): Promise<number | undefined> => {
        try {
          let target = dest;
          if (typeof target === 'string') {
            target = await (pdf as unknown as { getDestination: (name: string) => Promise<unknown> }).getDestination(target);
          }
          if (!Array.isArray(target) || target.length === 0) return undefined;
          const first = target[0] as unknown;
          if (typeof first === 'number') return first + 1;
          if (first && typeof first === 'object') {
            const pageIndex = await (pdf as unknown as { getPageIndex: (ref: unknown) => Promise<number> }).getPageIndex(first);
            return pageIndex + 1;
          }
        } catch {
          /* 解析不到的条目不收 */
        }
        return undefined;
      };
      const walk = async (entries: unknown[], level: number): Promise<void> => {
        for (const raw of entries) {
          if (!raw || typeof raw !== 'object') continue;
          const entry = raw as { title?: unknown; dest?: unknown; items?: unknown[] };
          const title = normalizeExtractedText(String(entry.title ?? '')).replace(/\s+/g, ' ').trim();
          const page = title ? await resolveDestPage(entry.dest) : undefined;
          if (title && page && page >= 1) outline.push({ title, level: Math.min(6, Math.max(1, level)), page });
          if (Array.isArray(entry.items) && entry.items.length) await walk(entry.items, level + 1);
        }
      };
      if (Array.isArray(rawOutline)) await walk(rawOutline, 1);
    } catch {
      outline = [];
    }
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

  const removed = { repeated: 0, pageNumbers: 0, watermark: 0, toc: 0 };
  const cleanedLine = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (PAGE_NUMBER_LINE.test(trimmed)) {
      removed.pageNumbers += 1;
      return false;
    }
    // 水印：独立成行 + 严格词表 + 跨页重复（只在单页出现的「机密」可能是正文，不删）
    if (WATERMARK_LINE.test(trimmed) && (lineFreq.get(trimmed.replace(/\s+/g, ' ')) ?? 0) >= 2) {
      removed.watermark += 1;
      return false;
    }
    // 目录：目录标题 + 「标题……页码」条目（点线引导是强特征，不会误伤普通正文）。
    // 放在「跨页重复行」之前：目录行/目录标题也会跨页重复，先判目录计数才准。
    if (TOC_HEADING_LINE.test(trimmed) || TOC_ENTRY_LINE.test(trimmed)) {
      removed.toc += 1;
      return false;
    }
    if (pageCount >= 2 && repeatedHeader(trimmed)) {
      removed.repeated += 1;
      return false;
    }
    return true;
  };

  const outlineByPage = new Map<number, Array<{ title: string; level: number }>>();
  for (const entry of outline) {
    const list = outlineByPage.get(entry.page) ?? [];
    list.push({ title: entry.title, level: entry.level });
    outlineByPage.set(entry.page, list);
  }

  pages.forEach((pageText, index) => {
    const page = index + 1;
    const rawLines = pageText.split(/\r?\n/);
    const lines = rawLines
      .map((l) => l.replace(/\s+$/, ''))
      .filter(cleanedLine);
    charCount += lines.reduce((sum, l) => sum + l.trim().length, 0);

    // 多栏 / 错行风险提示：长短行剧烈交替的页（已按双栏重排过的页不再提示）
    if (lines.length >= 6 && !columnPages.has(page)) {
      const short = lines.filter((l) => l.trim().length < 20).length;
      const long = lines.filter((l) => l.trim().length > 40).length;
      if (short / lines.length > 0.4 && long / lines.length > 0.3) warnings.add('multi_column_suspect');
    }

    // 书签大纲优先：页首补一条 outline 标题（若正文里已有同名标题/行则不重复补）
    const normalizedLines = new Set(lines.map((l) => normalizeExtractedText(l.trim()).replace(/\s+/g, ' ')));
    for (const entry of outlineByPage.get(page) ?? []) {
      const key = normalizeExtractedText(entry.title).replace(/\s+/g, ' ');
      if (normalizedLines.has(key)) continue;
      elements.push({ type: 'heading', page, text: entry.title, level: entry.level });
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
      // 表格结构化：列之间空白 → Markdown 表格（表头 + 分隔行）
      elements.push({ type: 'table', page, text: tableToMarkdown(tableBuf.join('\n')) });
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
    removed,
    ...(outline.length ? { outline } : {}),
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
