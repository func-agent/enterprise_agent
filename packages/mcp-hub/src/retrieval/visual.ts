/**
 * 视觉检索客户端（P2/P3）—— 调外部多模态 embedding 服务的文本侧。
 *
 * 服务契约（与网关上传时页图向量化共用）：
 *   POST <baseUrl>/embed { texts?: string[], images?: string[] } → { embeddings: number[][] }
 * 默认关闭（KNOWLEDGE_VISUAL_ENABLED=false），未配服务时完全不参与检索。
 */
export interface VisualClient {
  embedText(query: string): Promise<number[]>;
}

export class HttpVisualClient implements VisualClient {
  constructor(private readonly opts: { baseUrl: string; timeoutMs?: number }) {}

  async embedText(query: string): Promise<number[]> {
    const res = await fetch(`${this.opts.baseUrl.replace(/\/+$/, '')}/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: [query] }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 20_000),
    });
    if (!res.ok) throw new Error(`视觉向量服务 HTTP ${res.status}`);
    const data = (await res.json()) as { embeddings?: number[][] };
    const vec = data.embeddings?.[0];
    if (!Array.isArray(vec)) throw new Error('视觉向量服务返回缺少 embeddings[0]');
    return vec;
  }
}
