/**
 * Reranker 客户端（P1）—— 走 TEI 的 `/rerank` 端点。
 *
 * TEI 请求：POST {baseUrl}/rerank { query, texts, truncate? }
 * TEI 响应：[{ index, score }]（按相关性降序；本客户端按 index 映射回原候选）
 */
export interface RerankScore {
  index: number;
  score: number;
}

export interface Reranker {
  rerank(query: string, texts: string[]): Promise<RerankScore[]>;
}

export interface TeiRerankerOptions {
  baseUrl: string;
  timeoutMs?: number;
}

export class TeiReranker implements Reranker {
  constructor(private readonly opts: TeiRerankerOptions) {}

  async rerank(query: string, texts: string[]): Promise<RerankScore[]> {
    if (!texts.length) return [];
    const res = await fetch(`${this.opts.baseUrl.replace(/\/+$/, '')}/rerank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, texts, truncate: true }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new Error(`TEI rerank HTTP ${res.status}`);
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data)) throw new Error('TEI rerank 返回格式非法');
    return (data as Array<Record<string, unknown>>).map((item, order) => ({
      index: Number(item.index ?? order),
      score: Number(item.score ?? 0),
    }));
  }
}
