/**
 * Office（Word / Excel / PPT —— OOXML：.docx / .xlsx / .pptx）解析。
 *
 * 复用 PDF 的「解析 → ParsedDocument → 结构感知父子分块 → staging → 审批回放」
 * 链路：本文件只负责把 OOXML 抽取成与 PDF 相同的 `ParsedDocument` 结构
 * （标题 / 段落 / 表格 + Markdown + 页码/页数），不引入外部解析服务或重量级依赖。
 *
 * 安全边界：
 *   - 不信任上传文件：内置最小 ZIP 目录读取，限制条目数、单条目与累计展开大小，
 *     校验 CRC32，拒绝加密 ZIP / 加密 OOXML（OLE 容器）与旧版二进制 .doc/.xls/.ppt；
 *   - XML 扫描器只做文本抽取，不解析 DTD / 外部实体；拒绝 `<!ENTITY`；
 *   - 输出元素与字符数受 `ParseLimits` 约束，空文本/超限明确报错，不落空壳文档。
 *
 * 页码口径（与 PDF 统一用 pageNo/page）：Word 按显式分页符/分页标记（无分页符时为 1 页）；
 * Excel 每个非空工作表一页；PPT 每张幻灯片一页。
 */
import { inflateRawSync } from 'node:zlib';
import {
  elementsToMarkdown,
  normalizeExtractedText,
  type ParsedDocument,
  type ParsedElement,
  type ParseLimits,
} from './pdf.js';

export type OfficeSourceType = 'docx' | 'xlsx' | 'pptx';

export const OFFICE_MIME: Record<OfficeSourceType, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export const OFFICE_LABEL: Record<OfficeSourceType, string> = {
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PPT',
};

export const OFFICE_EXTENSION: Record<OfficeSourceType, string> = {
  docx: 'docx',
  xlsx: 'xlsx',
  pptx: 'pptx',
};

export type OfficeErrorCode =
  | 'not_office'
  | 'office_too_large'
  | 'office_legacy_format'
  | 'office_macro_format'
  | 'office_encrypted'
  | 'office_too_many_pages'
  | 'office_no_text'
  | 'office_too_long'
  | 'office_parse_failed';

export class OfficeParseError extends Error {
  constructor(
    readonly code: OfficeErrorCode,
    message: string,
    readonly status = 422,
  ) {
    super(message);
    this.name = 'OfficeParseError';
  }
}

export interface ParsedOfficeFile {
  sourceType: OfficeSourceType;
  sourceMime: string;
  document: ParsedDocument;
}

// ─────────────────────────────────────────────────────────────────────────────
// ZIP（仅读取 OOXML 所需的目录 + 按条目解压）
// ─────────────────────────────────────────────────────────────────────────────

const MAX_ENTRIES = 2048;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_READ_BYTES = 96 * 1024 * 1024;
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

interface ZipEntryMeta {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

class ZipArchive {
  private readonly entries = new Map<string, ZipEntryMeta>();
  private readonly cache = new Map<string, Buffer>();
  private totalRead = 0;

  constructor(private readonly buf: Buffer) {
    if (buf.length < 22) throw new OfficeParseError('not_office', '不是受支持的 Office 文档（缺少 ZIP 目录）');
    let eocd = -1;
    const min = Math.max(0, buf.length - 22 - 0xffff);
    for (let i = buf.length - 22; i >= min; i -= 1) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new OfficeParseError('not_office', '不是受支持的 Office 文档（缺少 ZIP 目录）');
    const totalEntries = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new OfficeParseError('office_too_large', '暂不支持 ZIP64 格式的 Office 文档');
    }
    if (totalEntries > MAX_ENTRIES) {
      throw new OfficeParseError('office_too_large', `Office 文档条目过多（上限 ${MAX_ENTRIES}）`);
    }
    if (cdOffset + cdSize > buf.length) {
      throw new OfficeParseError('office_parse_failed', 'Office 文档 ZIP 目录损坏');
    }
    let p = cdOffset;
    for (let i = 0; i < totalEntries; i += 1) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
        throw new OfficeParseError('office_parse_failed', 'Office 文档 ZIP 目录损坏');
      }
      const flags = buf.readUInt16LE(p + 8);
      const method = buf.readUInt16LE(p + 10);
      const crc = buf.readUInt32LE(p + 16);
      const compressedSize = buf.readUInt32LE(p + 20);
      const uncompressedSize = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      const localOffset = buf.readUInt32LE(p + 42);
      if (p + 46 + nameLen + extraLen + commentLen > buf.length) {
        throw new OfficeParseError('office_parse_failed', 'Office 文档 ZIP 目录损坏');
      }
      const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
      p += 46 + nameLen + extraLen + commentLen;
      if (flags & 0x1) {
        throw new OfficeParseError('office_encrypted', 'Office 文档已加密，请先移除密码保护后再上传');
      }
      if (!name || name.endsWith('/')) continue;
      if (name.startsWith('/') || name.includes('\\') || name.split('/').some((seg) => seg === '..')) {
        throw new OfficeParseError('office_parse_failed', `Office 文档包含非法路径条目（${name.slice(0, 80)}）`);
      }
      if (uncompressedSize > MAX_ENTRY_BYTES) {
        throw new OfficeParseError('office_too_large', `Office 文档内部条目过大（${name}）`);
      }
      if (!this.entries.has(name)) {
        this.entries.set(name, { name, flags, method, crc, compressedSize, uncompressedSize, localOffset });
      }
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  read(name: string): Buffer {
    const cached = this.cache.get(name);
    if (cached) return cached;
    const meta = this.entries.get(name);
    if (!meta) throw new OfficeParseError('office_parse_failed', `Office 文档缺少 ${name}`);
    if (meta.localOffset + 30 > this.buf.length || this.buf.readUInt32LE(meta.localOffset) !== 0x04034b50) {
      throw new OfficeParseError('office_parse_failed', 'Office 文档条目头损坏');
    }
    const nameLen = this.buf.readUInt16LE(meta.localOffset + 26);
    const extraLen = this.buf.readUInt16LE(meta.localOffset + 28);
    const start = meta.localOffset + 30 + nameLen + extraLen;
    const end = start + meta.compressedSize;
    if (end > this.buf.length) throw new OfficeParseError('office_parse_failed', 'Office 文档条目数据损坏');
    const raw = this.buf.subarray(start, end);
    let data: Buffer;
    if (meta.method === 0) {
      data = Buffer.from(raw);
    } else if (meta.method === 8) {
      try {
        const maxOut = Math.min(MAX_ENTRY_BYTES, Math.max(1, meta.uncompressedSize || MAX_ENTRY_BYTES));
        data = inflateRawSync(raw, { maxOutputLength: maxOut });
      } catch {
        throw new OfficeParseError('office_too_large', 'Office 文档解压失败或条目超过大小限制');
      }
    } else {
      throw new OfficeParseError('office_parse_failed', `Office 文档使用了不支持的压缩方式（${meta.method}）`);
    }
    if (meta.uncompressedSize > 0 && data.length !== meta.uncompressedSize) {
      throw new OfficeParseError('office_parse_failed', 'Office 文档条目长度校验失败');
    }
    if (meta.crc !== 0 && crc32(data) !== meta.crc) {
      throw new OfficeParseError('office_parse_failed', 'Office 文档条目校验失败（CRC 不匹配）');
    }
    this.totalRead += data.length;
    if (this.totalRead > MAX_TOTAL_READ_BYTES) {
      throw new OfficeParseError('office_too_large', 'Office 文档展开体积超过上限');
    }
    this.cache.set(name, data);
    return data;
  }

  readText(name: string): string {
    return this.read(name).toString('utf8').replace(/^\uFEFF/, '');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 最小 XML 扫描器（仅文本抽取，不解析 DTD/外部实体）
// ─────────────────────────────────────────────────────────────────────────────

interface XmlElement {
  kind: 'element';
  name: string;
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}
interface XmlText {
  kind: 'text';
  text: string;
}
type XmlNode = XmlElement | XmlText;

function localName(name: string): string {
  const idx = name.indexOf(':');
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_all, entity: string) => {
    switch (entity) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const code = entity.startsWith('#x') || entity.startsWith('#X')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
        try {
          return String.fromCodePoint(code);
        } catch {
          return '';
        }
      }
    }
  });
}

function findTagEnd(xml: string, start: number): number {
  let quote = '';
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i]!;
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseXml(xml: string): XmlElement {
  if (/<!ENTITY/i.test(xml)) {
    throw new OfficeParseError('office_parse_failed', 'Office XML 含不支持的外部实体声明');
  }
  const root: XmlElement = { kind: 'element', name: '#root', local: '#root', attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  let i = 0;
  const appendText = (value: string): void => {
    if (!value) return;
    const decoded = decodeXmlEntities(value);
    if (!decoded) return;
    stack[stack.length - 1]!.children.push({ kind: 'text', text: decoded });
  };
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      appendText(xml.slice(i));
      break;
    }
    if (lt > i) appendText(xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end < 0 ? xml.length : end + 2;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      stack[stack.length - 1]!.children.push({
        kind: 'text',
        text: xml.slice(lt + 9, end < 0 ? xml.length : end),
      });
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      i = end < 0 ? xml.length : end + 1;
      continue;
    }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0) break;
    let tag = xml.slice(lt + 1, gt).trim();
    if (tag.startsWith('/')) {
      const closingLocal = localName(tag.slice(1).trim().split(/\s/)[0] ?? '');
      for (let idx = stack.length - 1; idx >= 1; idx -= 1) {
        if (stack[idx]!.local === closingLocal) {
          stack.length = idx;
          break;
        }
      }
      i = gt + 1;
      continue;
    }
    const selfClosing = tag.endsWith('/');
    if (selfClosing) tag = tag.slice(0, -1).trim();
    const nameMatch = /^([^\s/>]+)([\s\S]*)$/.exec(tag);
    if (!nameMatch) {
      i = gt + 1;
      continue;
    }
    const name = nameMatch[1]!;
    const attrStr = nameMatch[2] ?? '';
    const attrs: Record<string, string> = {};
    const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(attrStr)) !== null) {
      attrs[attrMatch[1]!] = decodeXmlEntities(attrMatch[2] ?? attrMatch[3] ?? '');
    }
    const node: XmlElement = { kind: 'element', name, local: localName(name), attrs, children: [] };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing) stack.push(node);
    i = gt + 1;
  }
  if (stack.length > 1) {
    throw new OfficeParseError('office_parse_failed', 'Office XML 结构不完整');
  }
  return root;
}

function elementChildren(node: XmlElement): XmlElement[] {
  return node.children.filter((child): child is XmlElement => child.kind === 'element');
}

function childByLocal(node: XmlElement, local: string): XmlElement | undefined {
  return elementChildren(node).find((child) => child.local === local);
}

function childrenByLocal(node: XmlElement, local: string): XmlElement[] {
  return elementChildren(node).filter((child) => child.local === local);
}

function descendants(node: XmlElement, local: string): XmlElement[] {
  const out: XmlElement[] = [];
  const visit = (current: XmlElement): void => {
    for (const child of elementChildren(current)) {
      if (child.local === local) out.push(child);
      visit(child);
    }
  };
  visit(node);
  return out;
}

function firstDescendant(node: XmlElement | undefined, local: string): XmlElement | undefined {
  if (!node) return undefined;
  for (const child of elementChildren(node)) {
    if (child.local === local) return child;
    const nested = firstDescendant(child, local);
    if (nested) return nested;
  }
  return undefined;
}

/** 按精确属性名优先、再按 localName 回退（兼容 `w:val` / `val`）。 */
function attr(node: XmlElement | undefined, name: string): string | undefined {
  if (!node) return undefined;
  if (name in node.attrs) return node.attrs[name];
  const local = localName(name);
  for (const [key, value] of Object.entries(node.attrs)) {
    if (localName(key) === local) return value;
  }
  return undefined;
}

function attrExact(node: XmlElement | undefined, name: string): string | undefined {
  return node ? node.attrs[name] : undefined;
}

function rawText(node: XmlElement): string {
  let out = '';
  for (const child of node.children) {
    if (child.kind === 'text') out += child.text;
    else out += rawText(child);
  }
  return out;
}

function xmlText(node: XmlElement | undefined): string {
  return node ? rawText(node) : '';
}

// ─────────────────────────────────────────────────────────────────────────────
// 公共文本工具
// ─────────────────────────────────────────────────────────────────────────────

function normalizeOfficeText(text: string): string {
  return normalizeExtractedText(text)
    .replace(/\u00a0/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeParagraphText(text: string): string {
  return normalizeOfficeText(text).replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function markdownTableFromRows(rows: string[][]): string {
  const cleaned = rows
    .map((row) => row.map((cell) => cell.replace(/[\t\r\n]+/g, ' ').replace(/\|/g, '\\|').trim()))
    .filter((row) => row.some((cell) => cell.length > 0));
  if (cleaned.length === 0) return '';
  const width = Math.max(...cleaned.map((row) => row.length));
  if (width === 0) return '';
  const padded = cleaned.map((row) => [...row, ...Array.from({ length: width - row.length }, () => '')]);
  const header = padded[0]!;
  const body = padded.slice(1);
  if (width === 1) {
    return [header[0] ?? '', ...body.map((row) => row[0] ?? '')].filter(Boolean).join('\n');
  }
  return [
    `| ${header.join(' | ')} |`,
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...body.map((row) => `| ${row.join(' | ')} |`),
  ].join('\n');
}

function assertPageLimit(page: number, limits: ParseLimits): void {
  if (page > limits.maxPages) {
    throw new OfficeParseError(
      'office_too_many_pages',
      `Office 文档页数/工作表数/幻灯片数超过上限（${limits.maxPages}）`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Word（.docx）
// ─────────────────────────────────────────────────────────────────────────────

function parseDocxStyles(archive: ZipArchive): Map<string, number> {
  const levels = new Map<string, number>();
  if (!archive.has('word/styles.xml')) return levels;
  const root = parseXml(archive.readText('word/styles.xml'));
  for (const style of descendants(root, 'style')) {
    if (attr(style, 'type') !== 'paragraph') continue;
    const id = attr(style, 'styleId');
    if (!id) continue;
    const name = attr(childByLocal(style, 'name'), 'val') ?? '';
    const pPr = childByLocal(style, 'pPr');
    const outline = pPr ? attr(childByLocal(pPr, 'outlineLvl'), 'val') : undefined;
    let level: number | undefined;
    const source = name.trim();
    const direct = /^(?:heading|标题)\s*([1-6])$/i.exec(source) ?? /^heading([1-6])$/i.exec(id);
    if (direct) level = Number(direct[1]);
    else if (/^(?:title|标题)$/i.test(source)) level = 1;
    else if (outline !== undefined && /^\d+$/.test(outline)) {
      const n = Number(outline);
      if (n >= 0 && n < 9) level = Math.min(6, n + 1);
    }
    if (level) levels.set(id, level);
  }
  return levels;
}

function docxHeadingLevel(
  styleId: string | undefined,
  pPr: XmlElement | undefined,
  styles: Map<string, number>,
): number | undefined {
  if (pPr) {
    const outline = attr(childByLocal(pPr, 'outlineLvl'), 'val');
    if (outline !== undefined && /^\d+$/.test(outline)) {
      const n = Number(outline);
      if (n >= 0 && n < 9) return Math.min(6, n + 1);
    }
  }
  if (!styleId) return undefined;
  const mapped = styles.get(styleId);
  if (mapped) return mapped;
  const m = /^(?:heading|标题)\s*([1-6])$/i.exec(styleId) ?? /^Heading([1-6])$/i.exec(styleId);
  if (m) return Number(m[1]);
  if (/^(?:title|标题)$/i.test(styleId)) return 1;
  return undefined;
}

/** 抽取 Word 段落中的文本（保留显式分页符 `\f` 与换行 `\n`）。 */
function collectDocxRuns(node: XmlElement): string {
  let out = '';
  for (const child of node.children) {
    if (child.kind === 'text') continue;
    const local = child.local;
    if (local === 't') {
      out += rawText(child);
    } else if (local === 'tab') {
      out += '\t';
    } else if (local === 'br') {
      out += attr(child, 'type') === 'page' ? '\f' : '\n';
    } else if (local === 'cr') {
      out += '\n';
    } else if (local === 'lastRenderedPageBreak') {
      out += '\f';
    } else if (local === 'noBreakHyphen') {
      out += '-';
    } else if (local === 'drawing' || local === 'pict') {
      // 文本框内容在 drawing/pict 的 txbxContent 里：按正文抽取，避免整段丢失。
      // 不直接递归 drawing，避免把图形的 a:t 等非正文文本混进来。
      const boxes: string[] = [];
      for (const box of descendants(child, 'txbxContent')) {
        const paragraphs: string[] = [];
        for (const p of descendants(box, 'p')) {
          const text = normalizeParagraphText(collectDocxRuns(p).replace(/\f/g, ' '));
          if (text) paragraphs.push(text);
        }
        if (paragraphs.length > 0) boxes.push(paragraphs.join('\n'));
      }
      if (boxes.length > 0) {
        out += `${out && !out.endsWith('\n') ? '\n' : ''}${boxes.join('\n')}`;
      }
    } else if (
      local === 'instrText'
      || local === 'delText'
      || local === 'rPr'
      || local === 'pPr'
      || local === 'tblPr'
      || local === 'trPr'
      || local === 'tcPr'
      || local === 'sectPr'
      || local === 'object'
      || local === 'footnoteReference'
      || local === 'endnoteReference'
      || local === 'commentReference'
      || local === 'fldChar'
    ) {
      continue;
    } else {
      out += collectDocxRuns(child);
    }
  }
  return out;
}

function docxCellText(tc: XmlElement): string {
  const parts: string[] = [];
  const visit = (node: XmlElement): void => {
    for (const child of elementChildren(node)) {
      if (child.local === 'p') {
        const text = normalizeParagraphText(collectDocxRuns(child).replace(/\f/g, ' '));
        if (text) parts.push(text);
      } else if (child.local === 'tbl') {
        continue;
      } else {
        visit(child);
      }
    }
  };
  visit(tc);
  return parts.join(' ').trim();
}

function parseDocx(archive: ZipArchive, limits: ParseLimits): ParsedDocument {
  if (!archive.has('word/document.xml')) {
    throw new OfficeParseError('not_office', '不是有效的 Word 文档（缺少 word/document.xml）');
  }
  const root = parseXml(archive.readText('word/document.xml'));
  const body = firstDescendant(root, 'body') ?? root;
  const styles = parseDocxStyles(archive);
  const elements: ParsedElement[] = [];
  const warnings = new Set<string>();
  let page = 1;
  let maxPage = 1;

  const emit = (type: ParsedElement['type'], text: string, level?: number): void => {
    if (!text) return;
    elements.push({ type, page, text, ...(level ? { level } : {}) });
  };

  const processParagraph = (p: XmlElement): void => {
    const pPr = childByLocal(p, 'pPr');
    const styleId = pPr ? attr(childByLocal(pPr, 'pStyle'), 'val') : undefined;
    const level = docxHeadingLevel(styleId, pPr, styles);
    const isList = Boolean(pPr && childByLocal(pPr, 'numPr'));
    const raw = collectDocxRuns(p);
    const pieces = raw.split('\f');
    for (let idx = 0; idx < pieces.length; idx += 1) {
      const text = normalizeParagraphText(pieces[idx]!);
      if (text) {
        if (level && text.length <= 120) emit('heading', text, level);
        else emit(isList ? 'list' : 'paragraph', text);
      }
      if (idx < pieces.length - 1) {
        page += 1;
        assertPageLimit(page, limits);
        maxPage = Math.max(maxPage, page);
      }
    }
  };

  const processTable = (tbl: XmlElement): void => {
    const rows: string[][] = [];
    for (const tr of childrenByLocal(tbl, 'tr')) {
      const cells: string[] = [];
      for (const tc of childrenByLocal(tr, 'tc')) cells.push(docxCellText(tc));
      if (cells.some((cell) => cell.length > 0)) rows.push(cells);
    }
    const markdown = markdownTableFromRows(rows);
    if (markdown) elements.push({ type: 'table', page, text: markdown });
  };

  const walkBlocks = (container: XmlElement): void => {
    for (const child of elementChildren(container)) {
      if (child.local === 'p') {
        processParagraph(child);
      } else if (child.local === 'tbl') {
        processTable(child);
      } else if (
        child.local === 'sdt'
        || child.local === 'sdtContent'
        || child.local === 'customXml'
        || child.local === 'smartTag'
        || child.local === 'ins'
        || child.local === 'moveTo'
        || child.local === 'body'
      ) {
        walkBlocks(child);
      } else if (child.local === 'txbxContent') {
        // 文本框内段落按普通正文抽取
        walkBlocks(child);
      }
    }
  };
  walkBlocks(body);

  if (elements.length === 0) {
    throw new OfficeParseError('office_no_text', 'Word 文档中没有可抽取的文本内容');
  }
  const charCount = elements.reduce((sum, item) => sum + item.text.length, 0);
  if (charCount < 50) {
    throw new OfficeParseError('office_no_text', 'Word 文档正文过短或没有可检索文本');
  }
  if (charCount > limits.maxChars) {
    throw new OfficeParseError('office_too_long', `Word 文档文本量超过上限（${limits.maxChars} 字符）`);
  }
  assertPageLimit(maxPage, limits);
  const document: ParsedDocument = {
    parser: 'local-office',
    parserVersion: 'ooxml@1+chunker@1',
    pageCount: Math.max(1, maxPage),
    markdown: elementsToMarkdown(elements),
    elements,
    warnings: [...warnings],
    quality: warnings.size > 0 ? 'low' : 'ok',
    charCount,
  };
  return document;
}

// ─────────────────────────────────────────────────────────────────────────────
// Excel（.xlsx）
// ─────────────────────────────────────────────────────────────────────────────

function parseRels(archive: ZipArchive, path: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!archive.has(path)) return map;
  const root = parseXml(archive.readText(path));
  for (const rel of descendants(root, 'Relationship')) {
    const id = attr(rel, 'Id');
    const target = attr(rel, 'Target');
    const mode = attr(rel, 'TargetMode');
    if (id && target && mode !== 'External') map.set(id, target);
  }
  return map;
}

function resolvePartPath(baseDir: string, target: string): string {
  const raw = target.startsWith('/') ? target.slice(1) : `${baseDir}/${target}`;
  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function parseSharedStrings(archive: ZipArchive): string[] {
  if (!archive.has('xl/sharedStrings.xml')) return [];
  const root = parseXml(archive.readText('xl/sharedStrings.xml'));
  const result: string[] = [];
  for (const si of descendants(root, 'si')) {
    let text = '';
    const visit = (node: XmlElement): void => {
      for (const child of elementChildren(node)) {
        if (child.local === 'rPh') continue;
        if (child.local === 't') text += rawText(child);
        else visit(child);
      }
    };
    visit(si);
    result.push(normalizeOfficeText(text));
  }
  return result;
}

function columnIndexFromRef(ref: string | undefined, fallback: number): number {
  if (!ref) return fallback;
  const letters = /^([A-Za-z]+)/.exec(ref)?.[1]?.toUpperCase();
  if (!letters) return fallback;
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, index - 1);
}

function xlsxCellValue(cell: XmlElement, shared: string[]): string {
  const type = attr(cell, 't') ?? '';
  if (type === 'inlineStr') {
    const is = childByLocal(cell, 'is');
    return normalizeOfficeText(xmlText(is));
  }
  const v = childByLocal(cell, 'v');
  if (!v) return '';
  const raw = xmlText(v);
  if (type === 's') {
    const idx = Number(raw);
    return Number.isInteger(idx) ? (shared[idx] ?? '') : '';
  }
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return normalizeOfficeText(raw);
}

function extractSheetRows(root: XmlElement, shared: string[]): string[][] {
  const sheetData = firstDescendant(root, 'sheetData');
  if (!sheetData) return [];
  const rows: string[][] = [];
  const MAX_ROWS = 5000;
  const MAX_COLS = 200;
  for (const row of childrenByLocal(sheetData, 'row')) {
    if (rows.length >= MAX_ROWS) break;
    const cells: string[] = new Array(MAX_COLS).fill('');
    let sequential = 0;
    for (const cell of childrenByLocal(row, 'c')) {
      const col = Math.min(MAX_COLS - 1, columnIndexFromRef(attr(cell, 'r'), sequential));
      sequential = col + 1;
      cells[col] = xlsxCellValue(cell, shared);
    }
    let end = cells.length;
    while (end > 0 && !cells[end - 1]) end -= 1;
    if (end > 0) rows.push(cells.slice(0, end));
  }
  return rows;
}

function parseXlsx(archive: ZipArchive, limits: ParseLimits): ParsedDocument {
  if (!archive.has('xl/workbook.xml')) {
    throw new OfficeParseError('not_office', '不是有效的 Excel 文档（缺少 xl/workbook.xml）');
  }
  const workbook = parseXml(archive.readText('xl/workbook.xml'));
  const rels = parseRels(archive, 'xl/_rels/workbook.xml.rels');
  const shared = parseSharedStrings(archive);
  const sheetNodes = descendants(workbook, 'sheet');
  const elements: ParsedElement[] = [];
  const warnings = new Set<string>();
  let sheetPage = 0;

  for (let index = 0; index < sheetNodes.length; index += 1) {
    const sheetNode = sheetNodes[index]!;
    const name = (attr(sheetNode, 'name') ?? '').trim() || `Sheet ${index + 1}`;
    const rid = attrExact(sheetNode, 'r:id') ?? attr(sheetNode, 'id');
    const relTarget = rid ? rels.get(rid) : undefined;
    const target = relTarget ? resolvePartPath('xl', relTarget) : `xl/worksheets/sheet${index + 1}.xml`;
    if (!archive.has(target)) {
      warnings.add(`sheet_missing:${name}`);
      continue;
    }
    const root = parseXml(archive.readText(target));
    const rows = extractSheetRows(root, shared);
    if (rows.length === 0) continue;
    sheetPage += 1;
    assertPageLimit(sheetPage, limits);
    elements.push({ type: 'heading', page: sheetPage, level: 1, text: name });
    const markdown = markdownTableFromRows(rows);
    if (markdown) elements.push({ type: 'table', page: sheetPage, text: markdown });
  }

  if (elements.length === 0) {
    throw new OfficeParseError('office_no_text', 'Excel 文档中没有可抽取的单元格内容');
  }
  const charCount = elements.reduce((sum, item) => sum + item.text.length, 0);
  if (charCount < 50) {
    throw new OfficeParseError('office_no_text', 'Excel 文档内容过短或没有可检索文本');
  }
  if (charCount > limits.maxChars) {
    throw new OfficeParseError('office_too_long', `Excel 文档文本量超过上限（${limits.maxChars} 字符）`);
  }
  return {
    parser: 'local-office',
    parserVersion: 'ooxml@1+chunker@1',
    pageCount: Math.max(1, sheetPage),
    markdown: elementsToMarkdown(elements),
    elements,
    warnings: [...warnings],
    quality: warnings.size > 0 ? 'low' : 'ok',
    charCount,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// PowerPoint（.pptx）
// ─────────────────────────────────────────────────────────────────────────────

interface SlideParagraph {
  text: string;
  list: boolean;
}

function extractParagraphs(container: XmlElement): SlideParagraph[] {
  const out: SlideParagraph[] = [];
  for (const p of descendants(container, 'p')) {
    let text = '';
    const visit = (node: XmlElement): void => {
      for (const child of elementChildren(node)) {
        if (child.local === 't') text += rawText(child);
        else if (child.local === 'br') text += ' ';
        else if (child.local === 'pPr' || child.local === 'rPr') continue;
        else visit(child);
      }
    };
    visit(p);
    const normalized = normalizeParagraphText(text);
    if (!normalized) continue;
    const pPr = childByLocal(p, 'pPr');
    const bullet = pPr
      ? Boolean(
        childByLocal(pPr, 'buChar')
        || childByLocal(pPr, 'buAutoNum')
        || childByLocal(pPr, 'buBlip'),
      )
      : false;
    out.push({ text: normalized, list: bullet });
  }
  return out;
}

function collectSlide(container: XmlElement, title: string[], body: SlideParagraph[]): void {
  for (const child of elementChildren(container)) {
    if (child.local === 'sp') {
      const ph = firstDescendant(child, 'ph');
      const phType = attr(ph, 'type') ?? '';
      const txBody = firstDescendant(child, 'txBody');
      if (!txBody) continue;
      const paragraphs = extractParagraphs(txBody);
      if (phType === 'title' || phType === 'ctrTitle') {
        for (const p of paragraphs) title.push(p.text);
      } else {
        body.push(...paragraphs);
      }
    } else if (child.local === 'grpSp') {
      collectSlide(child, title, body);
    } else if (child.local === 'graphicFrame') {
      // 表格等图形框里的段落按正文抽取，避免漏掉表格文字
      body.push(...extractParagraphs(child));
    }
  }
}

function parsePptx(archive: ZipArchive, limits: ParseLimits): ParsedDocument {
  if (!archive.has('ppt/presentation.xml')) {
    throw new OfficeParseError('not_office', '不是有效的 PPT 文档（缺少 ppt/presentation.xml）');
  }
  const presentation = parseXml(archive.readText('ppt/presentation.xml'));
  const rels = parseRels(archive, 'ppt/_rels/presentation.xml.rels');
  const targets: string[] = [];
  for (const sldId of descendants(presentation, 'sldId')) {
    const rid = attrExact(sldId, 'r:id');
    const target = rid ? rels.get(rid) : undefined;
    if (target) targets.push(resolvePartPath('ppt', target));
  }
  if (targets.length === 0) {
    const fallback = archive
      .names()
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml/.exec(a)?.[1] ?? 0);
        const nb = Number(/slide(\d+)\.xml/.exec(b)?.[1] ?? 0);
        return na - nb;
      });
    targets.push(...fallback);
  }
  if (targets.length === 0) {
    throw new OfficeParseError('office_no_text', 'PPT 文档中没有幻灯片');
  }
  assertPageLimit(targets.length, limits);
  const elements: ParsedElement[] = [];
  let emittedPages = 0;
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
    if (!archive.has(target)) continue;
    const root = parseXml(archive.readText(target));
    const title: string[] = [];
    const body: SlideParagraph[] = [];
    const spTree = firstDescendant(root, 'spTree');
    if (spTree) collectSlide(spTree, title, body);
    const page = i + 1;
    const titleText = normalizeParagraphText(title.join(' '));
    if (titleText && body.length > 0) {
      elements.push({ type: 'heading', page, level: 2, text: titleText });
    } else if (titleText) {
      elements.push({ type: 'paragraph', page, text: titleText });
    }
    for (const item of body) {
      elements.push({ type: item.list ? 'list' : 'paragraph', page, text: item.text });
    }
    if (titleText || body.length > 0) emittedPages = Math.max(emittedPages, page);
  }
  if (elements.length === 0) {
    throw new OfficeParseError('office_no_text', 'PPT 文档中没有可抽取的文字内容');
  }
  const charCount = elements.reduce((sum, item) => sum + item.text.length, 0);
  if (charCount < 50) {
    throw new OfficeParseError('office_no_text', 'PPT 文档文字过短或没有可检索文本');
  }
  if (charCount > limits.maxChars) {
    throw new OfficeParseError('office_too_long', `PPT 文档文本量超过上限（${limits.maxChars} 字符）`);
  }
  return {
    parser: 'local-office',
    parserVersion: 'ooxml@1+chunker@1',
    pageCount: Math.max(1, targets.length || emittedPages),
    markdown: elementsToMarkdown(elements),
    elements,
    warnings: [],
    quality: 'ok',
    charCount,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 入口
// ─────────────────────────────────────────────────────────────────────────────

/** 解析 OOXML Office 文件（.docx / .xlsx / .pptx）；错误以 OfficeParseError 抛出。 */
export function parseOfficeFile(
  buf: Buffer,
  limits: ParseLimits,
  fileName?: string,
): ParsedOfficeFile {
  if (buf.length === 0) {
    throw new OfficeParseError('not_office', 'Office 文件内容为空');
  }
  if (buf.length > limits.maxBytes) {
    throw new OfficeParseError(
      'office_too_large',
      `Office 文件超过大小上限（${Math.floor(limits.maxBytes / 1024 / 1024)}MB）`,
      413,
    );
  }
  const lowerName = (fileName ?? '').toLowerCase();
  const extension = /\.([a-z0-9]+)$/.exec(lowerName)?.[1] ?? '';
  if (buf.subarray(0, 8).equals(OLE_MAGIC)) {
    if (extension === 'docx' || extension === 'xlsx' || extension === 'pptx') {
      throw new OfficeParseError(
        'office_encrypted',
        'Office 文档已加密或不是有效的 OOXML 文件，请移除密码保护后另存为 .docx/.xlsx/.pptx 再上传',
      );
    }
    throw new OfficeParseError(
      'office_legacy_format',
      '仅支持 .docx / .xlsx / .pptx；请将旧版 .doc/.xls/.ppt 另存为对应 OOXML 格式后上传',
    );
  }
  if (extension === 'doc' || extension === 'xls' || extension === 'ppt') {
    throw new OfficeParseError(
      'office_legacy_format',
      '仅支持 .docx / .xlsx / .pptx；请将旧版 .doc/.xls/.ppt 另存为对应 OOXML 格式后上传',
    );
  }
  if (extension === 'docm' || extension === 'xlsm' || extension === 'pptm') {
    throw new OfficeParseError(
      'office_macro_format',
      '不支持含宏的 Office 格式（.docm/.xlsm/.pptm）；请另存为 .docx/.xlsx/.pptx 后上传',
    );
  }
  if (extension && extension !== 'docx' && extension !== 'xlsx' && extension !== 'pptx') {
    throw new OfficeParseError('not_office', 'Office 文件扩展名必须是 .docx / .xlsx / .pptx，且与内容格式一致');
  }
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new OfficeParseError('not_office', '不是受支持的 Office 文档（需为 .docx / .xlsx / .pptx）');
  }

  let archive: ZipArchive;
  try {
    archive = new ZipArchive(buf);
  } catch (err) {
    if (err instanceof OfficeParseError) throw err;
    throw new OfficeParseError('office_parse_failed', 'Office 文档解析失败（ZIP 容器损坏）');
  }
  if (archive.has('word/vbaProject.bin') || archive.has('xl/vbaProject.bin') || archive.has('ppt/vbaProject.bin')) {
    throw new OfficeParseError(
      'office_macro_format',
      '文档内包含宏工程（vbaProject.bin），出于安全考虑已拒绝解析',
    );
  }
  let sourceType: OfficeSourceType;
  let document: ParsedDocument;
  if (archive.has('word/document.xml')) {
    sourceType = 'docx';
    document = parseDocx(archive, limits);
  } else if (archive.has('xl/workbook.xml')) {
    sourceType = 'xlsx';
    document = parseXlsx(archive, limits);
  } else if (archive.has('ppt/presentation.xml')) {
    sourceType = 'pptx';
    document = parsePptx(archive, limits);
  } else {
    throw new OfficeParseError(
      'not_office',
      '压缩包不含 Word / Excel / PPT 内容，不是受支持的 Office 文档',
    );
  }
  if (extension && extension !== sourceType) {
    throw new OfficeParseError(
      'not_office',
      `Office 文件扩展名（.${extension}）与内容格式（${sourceType}）不一致，已拒绝解析`,
    );
  }
  return {
    sourceType,
    sourceMime: OFFICE_MIME[sourceType],
    document,
  };
}
