import { useState } from 'react';
import type { ToolCallMessagePartComponent } from '@assistant-ui/react';
import { BookOpen, ChevronDown, ChevronUp, FileText, Search } from 'lucide-react';
import {
  knowledgeQueryFromArgs,
  parseKnowledgeOutput,
  toolOutcomeState,
} from '../../lib/tool-card-utils';
import { ToolCardFrame } from './ToolCardFrame';

/** 知识检索家族（knowledge.search / knowledge.list_documents 等）的语义化卡片。 */
export const KnowledgeToolCard: ToolCallMessagePartComponent = ({
  toolName,
  args,
  result,
  status,
}) => {
  const [rawOpen, setRawOpen] = useState(false);
  const state = toolOutcomeState(result, status?.type);
  const query = knowledgeQueryFromArgs(args);
  const { hits, empty, text } = parseKnowledgeOutput(result);
  const isSearch = /search/i.test(toolName);
  const hitCount = hits.length;

  const meta = (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {query ? (
        <span className="bg-primary/10 text-primary inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-xs">
          <Search className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{query}</span>
        </span>
      ) : (
        <span>{isSearch ? '知识库检索' : '知识库工具'}</span>
      )}
      {state === 'succeeded' && isSearch ? (
        <span className="text-muted-foreground">命中 {hitCount} 条</span>
      ) : null}
    </span>
  );

  return (
    <ToolCardFrame
      toolName={toolName}
      state={state}
      icon={<BookOpen className="size-3.5" aria-hidden="true" />}
      copyText={text || undefined}
      meta={meta}
    >
      {state === 'running' ? (
        <div className="space-y-1.5" aria-label="知识检索中">
          <div className="bg-muted/60 h-3 w-4/5 animate-pulse rounded-md" />
          <div className="bg-muted/50 h-3 w-2/3 animate-pulse rounded-md" />
        </div>
      ) : empty ? (
        <p className="text-muted-foreground text-xs leading-5">
          {text || '未检索到权限范围内的文档。'}
        </p>
      ) : hits.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {hits.slice(0, 6).map((hit) => (
            <li key={`${hit.index}-${hit.title}`} className="border-border/70 bg-background/40 rounded-md border p-2.5">
              <div className="flex items-start gap-2">
                <span className="bg-primary/10 text-primary mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md text-xs font-semibold tabular-nums">
                  {hit.index}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
                    <FileText className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
                    <span className="break-words">《{hit.title}》</span>
                  </p>
                  <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                    {hit.page ? <span>第 {hit.page} 页</span> : null}
                    {hit.section ? <span>章节「{hit.section}」</span> : null}
                    {typeof hit.score === 'number' ? (
                      <span className="inline-flex items-center gap-1">
                        得分
                        <span className="bg-muted inline-block h-1 w-10 overflow-hidden rounded-full align-middle">
                          <span
                            className="block h-full rounded-full bg-primary"
                            style={{ width: `${Math.max(0, Math.min(100, hit.score <= 1 ? hit.score * 100 : hit.score))}%` }}
                          />
                        </span>
                        <span className="tabular-nums">{hit.score.toFixed(2)}</span>
                      </span>
                    ) : null}
                  </div>
                  {hit.snippet ? (
                    <p className="text-muted-foreground mt-1.5 line-clamp-3 text-xs leading-5 whitespace-pre-wrap break-words">
                      {hit.snippet}
                    </p>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : text ? (
        <pre className="tool-json max-h-64 overflow-x-auto rounded-md p-2.5 text-xs leading-5 whitespace-pre-wrap break-words">
          {text.length > 1200 ? `${text.slice(0, 1200)}…` : text}
        </pre>
      ) : null}

      {hits.length > 0 && text ? (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setRawOpen((open) => !open)}
            className="text-muted-foreground hover:text-foreground inline-flex min-h-7 items-center gap-1 rounded-md px-1 text-xs transition-colors"
            aria-expanded={rawOpen}
          >
            {rawOpen ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
            {rawOpen ? '收起原始输出' : '查看原始输出'}
          </button>
          {rawOpen ? (
            <pre className="tool-json mt-1.5 max-h-56 overflow-x-auto rounded-md p-2.5 text-xs leading-5 whitespace-pre-wrap break-words">
              {text}
            </pre>
          ) : null}
        </div>
      ) : null}
    </ToolCardFrame>
  );
};
