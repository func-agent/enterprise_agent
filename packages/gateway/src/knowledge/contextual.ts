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
export interface ContextualChatMessage {
  role: 'system' | 'user';
  content: string;
}

/**
 * 用注入的 chat 函数为子块生成背景说明（返回成功写入的块数；失败不抛错）。
 *
 * 平台内部模型（LlmRouter）与外部 OpenAI 兼容接口都走这个入口，只换 chat 实现。
 */
export async function generateChunkContextsWithChat(
  chunks: ContextualizableChunk[],
  docTitle: string,
  chat: (messages: ContextualChatMessage[]) => Promise<string>,
  maxChunks = 100,
): Promise<number> {
  const targets = chunks
    .filter((c) => c.level === 'child' && !c.contextSummary)
    .slice(0, Math.max(1, maxChunks));
  if (!targets.length) return 0;
  let ok = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const index = cursor++;
      const chunk = targets[index];
      try {
        const text = await chat([
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: `文档：${docTitle}\n章节：${chunk.sectionPath ?? '（无）'}\n片段：${chunk.content.slice(0, 1500)}`,
          },
        ]);
        const summary = String(text ?? '')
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

export async function generateChunkContexts(
  chunks: ContextualizableChunk[],
  docTitle: string,
  cfg: ContextualConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  if (!cfg.url.trim() || !cfg.model.trim()) return 0;
  const endpoint = `${cfg.url.replace(/\/+$/, '')}/chat/completions`;
  return generateChunkContextsWithChat(
    chunks,
    docTitle,
    async (messages) => {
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
          messages,
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      if (!res.ok) throw new Error(`contextual LLM HTTP ${res.status}`);
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return String(data.choices?.[0]?.message?.content ?? '');
    },
    cfg.maxChunks,
  );
}
