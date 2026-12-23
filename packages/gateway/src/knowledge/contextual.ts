/**
 * Contextual Retrieval（P1，默认关）：给每个 child 块生成 50–100 字的背景说明，
 * 拼进检索文本（embedding / BM25），提升「指代不清的短片段」的召回率。
 *
 * 走 OpenAI 兼容的 /chat/completions 接口（配置 KNOWLEDGE_CONTEXTUAL_LLM_URL / _MODEL）。
 * **失败不阻塞入库**：单个块失败就跳过（回退无上下文），接口不可用则整体跳过。
 */
export interface ContextualConfig {
  url: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  maxChunks: number;
}

export interface ContextualizableChunk {
  level: 'parent' | 'child';
  sectionPath?: string;
  content: string;
  contextSummary?: string;
}

const SYSTEM_PROMPT =
  '你是知识库索引用助手。请用 50–100 个中文字符概括给定片段在整篇文档中讲什么，' +
  '补出该片段里缺省的指代（文档主题、章节上下文），只输出这段概括文字，不要加引号或解释。';

/** 为子块生成 contextSummary（返回成功写入的块数；失败不抛错） */
export async function generateChunkContexts(
  chunks: ContextualizableChunk[],
  docTitle: string,
  cfg: ContextualConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  if (!cfg.url.trim() || !cfg.model.trim()) return 0;
  const targets = chunks
    .filter((c) => c.level === 'child' && !c.contextSummary)
    .slice(0, Math.max(1, cfg.maxChunks));
  if (!targets.length) return 0;
  const endpoint = `${cfg.url.replace(/\/+$/, '')}/chat/completions`;
  let ok = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const index = cursor++;
      const chunk = targets[index];
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: cfg.model,
            temperature: 0,
            max_tokens: 120,
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              {
                role: 'user',
                content: `文档：${docTitle}\n章节：${chunk.sectionPath ?? '（无）'}\n片段：${chunk.content.slice(0, 1500)}`,
              },
            ],
          }),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const summary = String(data.choices?.[0]?.message?.content ?? '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 200);
        if (summary) {
          chunk.contextSummary = summary;
          ok += 1;
        }
      } catch {
        // 单块失败跳过：不阻塞入库
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()].slice(0, Math.min(4, targets.length)));
  return ok;
}
