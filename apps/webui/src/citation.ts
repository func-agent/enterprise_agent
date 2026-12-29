/**
 * 知识库引用文本解析（对话回答里的 `[文件名, p.N]`）。
 *
 * 与检索/引用生成侧约定的方括号格式一致；只接受标题 1–80 字符、页码 1–4 位，
 * 不在正文中凭空生成链接 —— 未匹配的文本原样保留。
 */
export interface CitationSegment {
  kind: 'text' | 'citation';
  text: string;
  title?: string;
  pageNo?: number;
}

const CITATION_PATTERN = /\[([^\[\]\n]{1,80}),\s*p\.(\d{1,4})\]/g;

export function splitCitationText(text: string): CitationSegment[] {
  const segments: CitationSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(CITATION_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor) segments.push({ kind: 'text', text: text.slice(cursor, index) });
    const pageNo = Number(match[2]);
    if (!Number.isInteger(pageNo) || pageNo <= 0 || pageNo > 9999) {
      segments.push({ kind: 'text', text: match[0] });
    } else {
      segments.push({ kind: 'citation', text: match[0], title: match[1]!.trim(), pageNo });
    }
    cursor = index + match[0].length;
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return segments.length > 0 ? segments : [{ kind: 'text', text }];
}
