/**
 * 产物与引用抽屉：从当前线程消息中收集引用（[标题, p.N]）与附件，无需模型额外输出。
 */
import { useAuiState } from '@assistant-ui/react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { useState } from 'react';
import { collectChatArtifacts } from '../../citation';

export function ArtifactDrawer({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const messages = useAuiState((state) => state.thread.messages);
  const artifacts = collectChatArtifacts(messages);
  const [copied, setCopied] = useState(false);
  const exportArtifacts = (format: 'markdown' | 'json'): void => {
    const markdown = [
      `# 产物与引用（${artifacts.citations.length} 引用 / ${artifacts.files.length} 附件 / ${artifacts.links.length} 链接 / ${artifacts.tools.length} 工具）`,
      '',
      '## 知识引用',
      ...(artifacts.citations.length ? artifacts.citations.map((c) => `- [${c.title}, p.${c.pageNo}]`) : ['- 无']),
      '',
      '## 附件',
      ...(artifacts.files.length ? artifacts.files.map((f) => `- ${f}`) : ['- 无']),
      '',
      '## 链接',
      ...(artifacts.links.length ? artifacts.links.map((l) => `- ${l}`) : ['- 无']),
      '',
      '## 工具调用',
      ...(artifacts.tools.length ? artifacts.tools.map((t) => `- ${t}`) : ['- 无']),
    ].join('\n');
    const content = format === 'json' ? JSON.stringify(artifacts, null, 2) : markdown;
    const blob = new Blob([content], { type: format === 'json' ? 'application/json' : 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `artifacts.${format === 'json' ? 'json' : 'md'}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  const copyCitations = async (): Promise<void> => {
    const text = artifacts.citations.map((c) => `[${c.title}, p.${c.pageNo}]`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>产物与引用</DialogTitle>
          <DialogDescription>当前工作任务中出现的知识引用与附件（点击引用可跳转知识库定位原文）。</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-ghost btn-sm min-h-6 text-xs" onClick={() => exportArtifacts('markdown')}>导出 Markdown</button>
          <button type="button" className="btn btn-ghost btn-sm min-h-6 text-xs" onClick={() => exportArtifacts('json')}>导出 JSON</button>
        </div>
        <div className="flex flex-col gap-4" data-artifact-drawer>
          <section>
            <h3 className="mb-1.5 text-xs font-semibold">知识引用（{artifacts.citations.length}）</h3>
            {artifacts.citations.length === 0 ? (
              <p className="text-muted-foreground text-xs">当前会话还没有知识库引用。</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {artifacts.citations.map((citation) => (
                  <li key={`${citation.title}-${citation.pageNo}`}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm min-h-6 w-full justify-start text-start text-xs"
                      onClick={() => {
                        window.dispatchEvent(new CustomEvent('eap:open-knowledge-citation', {
                          detail: { title: citation.title, pageNo: citation.pageNo },
                        }));
                        onOpenChange(false);
                      }}
                    >
                      [{citation.title}, p.{citation.pageNo}]
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {artifacts.links.length > 0 ? (
            <section>
              <h3 className="mb-1.5 text-xs font-semibold">链接（{artifacts.links.length}）</h3>
              <ul className="flex flex-col gap-1 text-xs">
                {artifacts.links.map((link) => (
                  <li key={link} className="break-all">
                    <a href={link} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">{link}</a>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {artifacts.tools.length > 0 ? (
            <section>
              <h3 className="mb-1.5 text-xs font-semibold">工具调用（{artifacts.tools.length}）</h3>
              <ul className="text-muted-foreground flex flex-wrap gap-1.5 text-xs">
                {artifacts.tools.map((tool) => <li key={tool} className="border-border rounded border px-1.5 py-0.5">{tool}</li>)}
              </ul>
            </section>
          ) : null}
          <section>
            <div className="mb-1.5 flex items-center justify-between">
              <h3 className="text-xs font-semibold">附件（{artifacts.files.length}）</h3>
              {artifacts.citations.length > 0 ? (
                <button type="button" className="btn btn-ghost btn-sm min-h-6 text-xs" onClick={() => void copyCitations()}>
                  {copied ? '已复制引用' : '复制引用列表'}
                </button>
              ) : null}
            </div>
            {artifacts.files.length === 0 ? (
              <p className="text-muted-foreground text-xs">当前会话没有附件。</p>
            ) : (
              <ul className="text-muted-foreground flex flex-col gap-1 text-xs">
                {artifacts.files.map((file) => <li key={file} className="break-all">{file}</li>)}
              </ul>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
