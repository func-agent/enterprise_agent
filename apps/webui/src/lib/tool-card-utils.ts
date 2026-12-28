/**
 * 工具结果卡片的纯解析工具：输出类型判断、知识检索命中解析、JSON 友好展示。
 * 单独放在 lib 下便于单测（不依赖 React）。
 */

export type ToolVisualState = 'running' | 'succeeded' | 'failed';

export interface KnowledgeHit {
  index: number;
  title: string;
  snippet: string;
  page?: number;
  section?: string;
  score?: number;
  sensitivity?: string;
}

export function stringifyToolValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function parseToolJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/** 根据 part status 与 result 形状推断卡片状态。 */
export function toolOutcomeState(result: unknown, statusType?: string): ToolVisualState {
  if (statusType === 'running' || statusType === 'requires-action') return 'running';
  if (statusType === 'incomplete') return 'failed';
  if (result === undefined || result === null) {
    return statusType === 'complete' ? 'succeeded' : 'running';
  }
  const parsed = parseToolJson(result);
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (record.ok === false || record.success === false || record.isError === true) return 'failed';
    if (typeof record.error === 'string' && record.error.trim()) return 'failed';
  }
  if (typeof parsed === 'string') {
    const text = parsed.trim();
    if (/^错误[:：]|^Error[:：]|^Failed[:：]|^工具调用失败/.test(text)) return 'failed';
    if (/^\{"?(ok|success)"?\s*:\s*false/.test(text)) return 'failed';
  }
  return 'succeeded';
}

export function knowledgeQueryFromArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  for (const key of ['query', 'q', 'keyword', 'question', 'text']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 120);
  }
  return '';
}

/**
 * 解析 `knowledge.search` 的文本输出（mcp-hub `renderHits` 格式）：
 *   [1] 《文档名》，第 3 页 [文档名, p.3]（来源 docId，章节「…」，密级 internal，得分 0.92）
 *   正文片段…
 *
 * 也兼容 JSON（`{ hits: [...] }` / `{ results: [...] }`）结构。
 */
export function parseKnowledgeOutput(result: unknown): {
  hits: KnowledgeHit[];
  empty: boolean;
  text: string;
} {
  const text = stringifyToolValue(result);
  if (!text.trim()) return { hits: [], empty: false, text: '' };
  if (/未检索到权限范围内的文档/.test(text)) return { hits: [], empty: true, text };

  const parsed = parseToolJson(result);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    const list = Array.isArray(record.hits)
      ? record.hits
      : Array.isArray(record.results)
        ? record.results
        : Array.isArray(record.documents)
          ? record.documents
          : null;
    if (list) {
      const hits = list
        .map((item, index): KnowledgeHit | null => {
          if (typeof item === 'string') {
            return item.trim() ? { index: index + 1, title: `命中 ${index + 1}`, snippet: item.trim() } : null;
          }
          if (!item || typeof item !== 'object') return null;
          const row = item as Record<string, unknown>;
          const title = typeof row.title === 'string'
            ? row.title
            : typeof row.name === 'string'
              ? row.name
              : typeof row.documentTitle === 'string'
                ? row.documentTitle
                : `命中 ${index + 1}`;
          const snippet = typeof row.snippet === 'string'
            ? row.snippet
            : typeof row.context === 'string'
              ? row.context
              : typeof row.content === 'string'
                ? row.content
                : typeof row.text === 'string'
                  ? row.text
                  : '';
          const page = typeof row.page === 'number'
            ? row.page
            : typeof row.pageNo === 'number'
              ? row.pageNo
              : undefined;
          const score = typeof row.score === 'number' ? row.score : undefined;
          return {
            index: index + 1,
            title,
            snippet,
            ...(page !== undefined ? { page } : {}),
            ...(typeof row.sectionPath === 'string' ? { section: row.sectionPath } : {}),
            ...(score !== undefined ? { score } : {}),
            ...(typeof row.sensitivity === 'string' ? { sensitivity: row.sensitivity } : {}),
          };
        })
        .filter((hit): hit is KnowledgeHit => hit !== null);
      return { hits, empty: hits.length === 0, text };
    }
  }

  if (typeof parsed !== 'string') return { hits: [], empty: false, text };

  const blocks = parsed.split(/\n{2,}/);
  const hits: KnowledgeHit[] = [];
  for (const block of blocks) {
    const match = /^\[(\d+)\]\s*《(.+?)》(?:\s*，第\s*(\d+)\s*页[^（]*)?（([^）\n]*)）\s*(?:\n([\s\S]*))?$/.exec(block.trim());
    if (!match) continue;
    const meta = match[4] ?? '';
    const scoreMatch = /得分\s*([\d.]+)/.exec(meta);
    const sectionMatch = /章节「(.+?)」/.exec(meta);
    const sensitivityMatch = /密级\s*([^\s，）]+)/.exec(meta);
    hits.push({
      index: Number(match[1]),
      title: match[2] ?? `命中 ${match[1]}`,
      snippet: (match[5] ?? '').trim(),
      ...(match[3] ? { page: Number(match[3]) } : {}),
      ...(sectionMatch?.[1] ? { section: sectionMatch[1] } : {}),
      ...(scoreMatch?.[1] ? { score: Number(scoreMatch[1]) } : {}),
      ...(sensitivityMatch?.[1] ? { sensitivity: sensitivityMatch[1] } : {}),
    });
  }
  return { hits, empty: hits.length === 0, text };
}
