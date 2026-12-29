/**
 * 产物与引用抽屉：从当前线程消息中收集引用（[标题, p.N]）与附件，无需模型额外输出。
 */
import { useAuiState } from '@assistant-ui/react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { collectChatArtifacts } from '../../citation';

export function ArtifactDrawer({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const messages = useAuiState((state) => state.thread.messages);
  const artifacts = collectChatArtifacts(messages);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>产物与引用</DialogTitle>
          <DialogDescription>当前工作任务中出现的知识引用与附件（点击引用可跳转知识库定位原文）。</DialogDescription>
        </DialogHeader>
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
          <section>
            <h3 className="mb-1.5 text-xs font-semibold">附件（{artifacts.files.length}）</h3>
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
