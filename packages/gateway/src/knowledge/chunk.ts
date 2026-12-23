/**
 * 结构感知的父子分块（见 docs/knowledge-pdf-design.md 3.2）。
 *
 * - 以标题为章节边界，维护 `sectionPath`（文档标题 > 一级 > 二级 …），**不跨章节**；
 * - **表格整表成块**（超长按行组切并重复表头行），不按固定字数一刀切；
 * - 父子两级：parent（约 1000–1500 tokens）用于返回给生成侧，child（约 300–500）
 *   用于检索索引；child 通过 `parentKey` 关联 parent；
 * - 页码（pageNo / pageEnd）、contentHash 齐全；输出确定、可单测（不生成随机 id）。
 *
 * 说明：章节路径与页码前缀在**索引时**拼（交给 mcp-hub 组 embedding / BM25 的
 * searchText），不污染 `content`——这样展示片段与前端预览不受前缀干扰。
 */
import { createHash } from 'node:crypto';
import type { ParsedDocument, ParsedElement } from './pdf.js';
import { PdfParseError } from './pdf.js';

export interface ChunkDraft {
  level: 'parent' | 'child';
  /** child 指向所属 parent 的 key（分块器内部标识，落库前由调用方换成真实 id） */
  parentKey?: string;
  /** 本块在文档内的全局顺序（parent 与 child 共用递增序号） */
  chunkIndex: number;
  chunkType: string;
  sectionPath?: string;
  pageNo?: number;
  pageEnd?: number;
  content: string;
  contentHash: string;
  tokenCount: number;
}

export interface ChunkOptions {
  docTitle: string;
  /** child 目标大小（按保守 token 估算：1 字符 ≈ 1 token） */
  chunkTargetTokens?: number;
  /** parent 目标大小 */
  parentTargetTokens?: number;
  maxChunks?: number;
}

const DEFAULT_CHUNK_TOKENS = 400;
const DEFAULT_PARENT_TOKENS = 1500;
const DEFAULT_MAX_CHUNKS = 5000;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length);
}

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 按句子/换行边界切分超长段落；最后兜底硬切 */
export function splitTextByBudget(text: string, budget: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= budget) return [trimmed];
  const out: string[] = [];
  let rest = trimmed;
  while (rest.length > budget) {
    const window = rest.slice(0, budget);
    // 优先在句末标点 / 换行处断开
    let cut = -1;
    for (const re of [/[。！？；!?;]\s*/g, /[，,、：:]\s*/g, /\n/g]) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(window)) !== null) cut = Math.max(cut, m.index + m[0].length);
      if (cut > budget * 0.3) break;
    }
    if (cut < budget * 0.3) cut = budget;
    const piece = rest.slice(0, cut).trim();
    if (piece) out.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** 超长表格按行组切分，每段保留表头；Markdown 表格还要把分隔行一起带上 */
export function splitTableByBudget(text: string, budget: number): string[] {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 2) return splitTextByBudget(text, budget);
  // Markdown 表格（`| a | b |` + `| --- | --- |`）的表头是**两行**：
  // 丢了分隔行就不是表格了（渲染会变成普通文本），所以按两行表头切。
  const markdown = lines[0]!.startsWith('|') && /^\|[\s:|-]+\|$/.test(lines[1] ?? '');
  const headerLines = markdown ? lines.slice(0, 2) : lines.slice(0, 1);
  const header = headerLines.join('\n');
  const rows = lines.slice(headerLines.length);
  const out: string[] = [];
  let buf: string[] = [];
  let len = header.length;
  const push = () => {
    if (!buf.length) return;
    out.push([...headerLines, ...buf].join('\n'));
    buf = [];
    len = header.length;
  };
  for (const row of rows) {
    if (len + row.length + 1 > budget && buf.length > 0) push();
    buf.push(row);
    len += row.length + 1;
  }
  push();
  return out;
}

/**
 * 把解析后的结构化文档切成父子块。
 *
 * @throws PdfParseError 块数超上限（pdf_too_long）
 */
export function chunkParsedDocument(doc: ParsedDocument, opts: ChunkOptions): ChunkDraft[] {
  const chunkBudget = Math.max(80, opts.chunkTargetTokens ?? DEFAULT_CHUNK_TOKENS);
  const parentBudget = Math.max(chunkBudget, opts.parentTargetTokens ?? DEFAULT_PARENT_TOKENS);
  const maxChunks = opts.maxChunks ?? DEFAULT_MAX_CHUNKS;
  const docTitle = opts.docTitle.trim();

  // —— 1) 按标题分节：元素带着自己的 sectionPath ——
  const headingStack: { level: number; text: string }[] = [];
  const sectionPathOf = (): string =>
    [docTitle, ...headingStack.sort((a, b) => a.level - b.level).map((h) => h.text)]
      .filter((s) => s.length > 0)
      .join(' > ');

  interface Section {
    path: string;
    elements: ParsedElement[];
  }
  const sections: Section[] = [];
  let current: Section | undefined;
  for (const el of doc.elements) {
    if (el.type === 'heading') {
      const level = el.level ?? 2;
      while (headingStack.length && headingStack[headingStack.length - 1].level >= level) headingStack.pop();
      headingStack.push({ level, text: el.text });
      continue;
    }
    const path = sectionPathOf();
    if (!current || current.path !== path) {
      current = { path, elements: [] };
      sections.push(current);
    }
    current.elements.push(el);
  }

  // —— 2) 节内聚合 parent，再拆 child ——
  const drafts: ChunkDraft[] = [];
  let chunkIndex = 0;
  let parentSeq = 0;

  const emitChunk = (
    level: 'parent' | 'child',
    content: string,
    meta: {
      parentKey?: string;
      chunkType: string;
      sectionPath?: string;
      pageNo?: number;
      pageEnd?: number;
    },
  ) => {
    const trimmed = content.trim();
    if (!trimmed) return;
    drafts.push({
      level,
      parentKey: meta.parentKey,
      chunkIndex: chunkIndex++,
      chunkType: meta.chunkType,
      sectionPath: meta.sectionPath,
      pageNo: meta.pageNo,
      pageEnd: meta.pageEnd,
      content: trimmed,
      contentHash: hashText(trimmed),
      tokenCount: estimateTokens(trimmed),
    });
  };

  const emitChildrenOf = (
    parentKey: string,
    elements: ParsedElement[],
    sectionPath: string,
  ) => {
    const pageNo = elements[0]?.page;
    const pageEnd = elements[elements.length - 1]?.page;
    // 合并连续同页/同类文本段，表格单独成块
    let textBuf = '';
    const flushText = () => {
      const text = textBuf.trim();
      textBuf = '';
      if (!text) return;
      for (const piece of splitTextByBudget(text, chunkBudget)) {
        emitChunk('child', piece, { parentKey, chunkType: 'text', sectionPath, pageNo, pageEnd });
      }
    };
    for (const el of elements) {
      if (el.type === 'table') {
        flushText();
        const parts = estimateTokens(el.text) > chunkBudget * 2
          ? splitTableByBudget(el.text, chunkBudget)
          : [el.text.trim()];
        for (const part of parts) {
          emitChunk('child', part, { parentKey, chunkType: 'table', sectionPath, pageNo: el.page, pageEnd: el.page });
        }
        continue;
      }
      const next = textBuf ? `${textBuf}\n${el.text}` : el.text;
      if (estimateTokens(next) > chunkBudget && textBuf.trim()) {
        flushText();
        textBuf = el.text;
      } else {
        textBuf = next;
      }
    }
    flushText();
  };

  for (const section of sections) {
    // 将本节的元素按 parent 目标大小分组
    const groups: ParsedElement[][] = [];
    let group: ParsedElement[] = [];
    let groupTokens = 0;
    for (const el of section.elements) {
      const tokens = estimateTokens(el.text);
      if (group.length > 0 && groupTokens + tokens > parentBudget) {
        groups.push(group);
        group = [];
        groupTokens = 0;
      }
      group.push(el);
      groupTokens += tokens;
    }
    if (group.length) groups.push(group);

    for (const groupElements of groups) {
      const parentKey = `p${++parentSeq}`;
      const parentContent = groupElements.map((e) => e.text).join('\n');
      const pageNo = groupElements[0]?.page;
      const pageEnd = groupElements[groupElements.length - 1]?.page;
      emitChunk('parent', parentContent, {
        chunkType: 'parent',
        sectionPath: section.path,
        pageNo,
        pageEnd,
      });
      // child 的 parentKey 是 `pN` 形式的父块序号；materializeChunks 按顺序映射到真实 id。
      emitChildrenOf(parentKey, groupElements, section.path);
    }
  }

  const childCount = drafts.filter((d) => d.level === 'child').length;
  if (childCount > maxChunks) {
    throw new PdfParseError('pdf_too_long', `分块数量超过上限（${maxChunks} 块）`);
  }
  return drafts;
}

/**
 * 给分块草稿分配真实 id：以 chunkIndex 为稳定依据，parent 在前、child 在后；
 * child.parentKey 是 `pN` 形式的父块序号，映射到对应 parent 的真实 id。
 */
export function materializeChunks(
  drafts: ChunkDraft[],
  makeId: () => string,
): (ChunkDraft & { id: string; parentId?: string })[] {
  const keyToId = new Map<string, string>();
  let parentSeq = 0;
  const out: (ChunkDraft & { id: string; parentId?: string })[] = [];
  for (const draft of drafts) {
    const id = makeId();
    if (draft.level === 'parent') {
      parentSeq += 1;
      keyToId.set(`p${parentSeq}`, id);
      out.push({ ...draft, id });
    } else {
      const parentId = draft.parentKey ? keyToId.get(draft.parentKey) : undefined;
      out.push({ ...draft, id, parentId });
    }
  }
  return out;
}
