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

export interface ChatCitationArtifact {
  title: string;
  pageNo: number;
}

export interface ChatArtifacts {
  citations: ChatCitationArtifact[];
  files: string[];
  links: string[];
  tools: string[];
}

/** 从 assistant-ui 线程消息里收集可点击引用与附件文件名（产物抽屉用）。 */
export function collectChatArtifacts(value: unknown): ChatArtifacts {
  const citations = new Map<string, ChatCitationArtifact>();
  const files = new Set<string>();
  const links = new Set<string>();
  const tools = new Set<string>();
  const seen = new WeakSet<object>();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      for (const segment of splitCitationText(node)) {
        if (segment.kind === 'citation' && segment.title && segment.pageNo) {
          citations.set(`${segment.title}\u0000${segment.pageNo}`, { title: segment.title, pageNo: segment.pageNo });
        }
      }
      for (const match of node.matchAll(/https?:\/\/[^\s)\]">']+/g)) links.add(match[0]);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const record = node as Record<string, unknown>;
    if ((record.type === 'file' || record.type === 'image') && typeof record.filename === 'string' && record.filename.trim()) {
      files.add(record.filename.trim());
    }
    if (typeof record.toolName === 'string' && record.toolName.trim()) tools.add(record.toolName.trim());
    if (typeof record.name === 'string' && record.name.trim() && (record.type === 'tool-call' || record.type === 'toolCall')) {
      tools.add(record.name.trim());
    }
    for (const child of Object.values(record)) walk(child);
  };
  walk(value);
  return { citations: [...citations.values()], files: [...files], links: [...links], tools: [...tools] };
}

/** 递归抽取消息中的文本（用于规则化 FollowUp 建议）。 */
export function collectChatText(value: unknown): string {
  const parts: string[] = [];
  const seen = new WeakSet<object>();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') { parts.push(node); return; }
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    for (const child of Object.values(node as Record<string, unknown>)) walk(child);
  };
  walk(value);
  return parts.join('\n');
}

export interface FollowUpPrompt {
  label: string;
  prompt: string;
}

/** 基于最后回答文本的规则化 FollowUp 建议（不调用模型）。 */
export function buildFollowUpPrompts(lastAnswerText: string): FollowUpPrompt[] {
  const text = lastAnswerText ?? '';
  const prompts: FollowUpPrompt[] = [];
  if (/\n\s*\d+[.、)]|步骤|首先|第一步/.test(text)) {
    prompts.push({ label: '整理成待办清单', prompt: '请把上面的步骤整理成可执行的待办清单，标注顺序与注意事项。' });
  }
  if (/\d+%|\d+\s*(元|天|个工作日)|对比|表格/.test(text)) {
    prompts.push({ label: '生成对比表', prompt: '请把上面的关键数字/要点整理成对比表格，便于审批与查阅。' });
  }
  if (CITATION_PATTERN.test(text)) {
    CITATION_PATTERN.lastIndex = 0;
    prompts.push({ label: '展开制度依据', prompt: '请展开说明引用条款的完整内容，并标注出处与页码。' });
  }
  if (prompts.length < 3) {
    prompts.push({ label: '总结以上要点', prompt: '请总结以上回答的要点，并列出可执行的下一步。' });
  }
  if (prompts.length < 3) {
    prompts.push({ label: '列出关键待办', prompt: '请把上面的结论整理成待办清单，标注负责人或优先级（如无法确定请说明）。' });
  }
  return prompts.slice(0, 3);
}
