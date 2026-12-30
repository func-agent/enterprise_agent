import { useEffect, useState } from 'react';
import type { KnowledgeDocVersionSummary } from '../../types';
import { formatDateTime } from '../../format';
import { diffLines, sideBySideDiff } from '../../library';

export interface KnowledgeVersionCompareView {
  leftLabel: string;
  rightLabel: string;
  leftContent: string;
  rightContent: string;
}

export function KnowledgeVersionPanel({
  versions,
  versionCompare,
  versionBusy = false,
  canWrite,
  onCompareVersion,
  onCompareVersions,
  onRestoreVersion,
  onCloseVersionCompare,
}: {
  versions: KnowledgeDocVersionSummary[];
  versionCompare: KnowledgeVersionCompareView | null;
  versionBusy?: boolean;
  canWrite: boolean;
  onCompareVersion?: (version: KnowledgeDocVersionSummary) => void;
  onCompareVersions?: (leftId: string, rightId: string) => void;
  onRestoreVersion?: (version: KnowledgeDocVersionSummary) => void;
  onCloseVersionCompare?: () => void;
}) {
  const [compareMode, setCompareMode] = useState<'unified' | 'side'>('unified');
  const [pairLeft, setPairLeft] = useState('current');
  const [pairRight, setPairRight] = useState(versions[0]?.id ?? 'current');
  useEffect(() => {
    if (pairRight === 'current' && versions.length > 0) setPairRight(versions[0]!.id);
    if (pairRight !== 'current' && versions.length > 0 && !versions.some((v) => v.id === pairRight)) {
      setPairRight(versions[0]!.id);
    }
  }, [versions, pairRight]);
  return (
    <div className="border-border rounded-lg border p-3" aria-label="历史版本">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium">历史版本（{versions.length}）</h3>
              {versionCompare && onCloseVersionCompare ? (
                <button type="button" className="btn btn-ghost btn-sm min-h-6" onClick={onCloseVersionCompare}>关闭对比</button>
              ) : null}
            </div>
            {versionCompare ? (
              <div aria-label="版本对比结果">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <p className="font-medium">
                    {versionCompare.leftLabel} → {versionCompare.rightLabel}
                    {(() => {
                      const rows = diffLines(versionCompare.leftContent, versionCompare.rightContent);
                      const added = rows.filter((r) => r.type === 'added').length;
                      const removed = rows.filter((r) => r.type === 'removed').length;
                      return (
                        <span className="text-muted-foreground ms-2 font-normal">（+{added} / -{removed} 行）</span>
                      );
                    })()}
                  </p>
                  <div role="group" aria-label="对比视图切换" className="flex items-center gap-1">
                    <button
                      type="button"
                      className={`btn btn-sm min-h-6 ${compareMode === 'unified' ? 'btn-primary' : 'btn-ghost'}`}
                      aria-pressed={compareMode === 'unified'}
                      onClick={() => setCompareMode('unified')}
                    >
                      统一视图
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm min-h-6 ${compareMode === 'side' ? 'btn-primary' : 'btn-ghost'}`}
                      aria-pressed={compareMode === 'side'}
                      onClick={() => setCompareMode('side')}
                    >
                      并排对比
                    </button>
                  </div>
                </div>
                {compareMode === 'unified' ? (
                  <div className="border-border bg-muted/20 max-h-64 overflow-auto rounded-md border p-2 text-xs">
                    {(() => {
                      const rows = diffLines(versionCompare.leftContent, versionCompare.rightContent);
                      return rows.map((row, index) => (
                        <div
                          key={index}
                          className={
                            row.type === 'added'
                              ? 'bg-success/10 text-success whitespace-pre-wrap'
                              : row.type === 'removed'
                                ? 'bg-destructive/10 text-destructive whitespace-pre-wrap'
                                : 'text-muted-foreground whitespace-pre-wrap'
                          }
                        >
                          {row.type === 'added' ? '+' : row.type === 'removed' ? '-' : ' '} {row.text || ' '}
                        </div>
                      ));
                    })()}
                  </div>
                ) : (
                  <div
                    className="border-border max-h-64 overflow-auto rounded-md border text-xs"
                    aria-label="版本并排对比结果"
                  >
                    <div className="bg-muted/40 grid grid-cols-2 gap-px border-b font-medium">
                      <div className="px-2 py-1">{versionCompare.leftLabel}</div>
                      <div className="px-2 py-1">{versionCompare.rightLabel}</div>
                    </div>
                    <div className="grid grid-cols-2 gap-px">
                      {sideBySideDiff(versionCompare.leftContent, versionCompare.rightContent).flatMap((row, index) => [
                        <div
                          key={`l-${index}`}
                          className={
                            row.leftType === 'removed'
                              ? 'bg-destructive/10 text-destructive whitespace-pre-wrap px-2'
                              : 'text-muted-foreground whitespace-pre-wrap px-2'
                          }
                        >
                          {row.left ?? ' '}
                        </div>,
                        <div
                          key={`r-${index}`}
                          className={
                            row.rightType === 'added'
                              ? 'bg-success/10 text-success whitespace-pre-wrap px-2'
                              : 'text-muted-foreground whitespace-pre-wrap px-2'
                          }
                        >
                          {row.right ?? ' '}
                        </div>,
                      ])}
                    </div>
                  </div>
                )}
              </div>
            ) : versions.length === 0 ? (
              <p className="text-muted-foreground text-xs">暂无历史版本；文档被覆盖写入时会保留旧版快照。</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {versions.map((version) => (
                  <li key={version.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span>
                      v{version.versionNo} · {version.title} · {version.contentLength} 字 · {formatDateTime(version.createdAt)}
                      {version.docVersion ? ` · ${version.docVersion}` : ''}
                    </span>
                    <span className="flex items-center gap-1">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm min-h-6"
                        disabled={versionBusy}
                        onClick={() => onCompareVersion?.(version)}
                      >
                        对比
                      </button>
                      {canWrite ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm min-h-6"
                          disabled={versionBusy}
                          onClick={() => onRestoreVersion?.(version)}
                        >
                          回滚
                        </button>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {versions.length > 1 && onCompareVersions ? (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                <select
                  aria-label="对比基准版本"
                  className="border-border bg-background h-7 rounded border px-1.5"
                  value={pairLeft}
                  onChange={(event) => setPairLeft(event.target.value)}
                >
                  <option value="current">当前版本</option>
                  {versions.map((version) => (
                    <option key={version.id} value={version.id}>v{version.versionNo}</option>
                  ))}
                </select>
                <span aria-hidden="true">→</span>
                <select
                  aria-label="对比目标版本"
                  className="border-border bg-background h-7 rounded border px-1.5"
                  value={pairRight}
                  onChange={(event) => setPairRight(event.target.value)}
                >
                  <option value="current">当前版本</option>
                  {versions.map((version) => (
                    <option key={version.id} value={version.id}>v{version.versionNo}</option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm min-h-7"
                  disabled={versionBusy || pairLeft === pairRight}
                  onClick={() => onCompareVersions(pairLeft, pairRight)}
                >
                  对比任意两版
                </button>
              </div>
            ) : null}
          </div>

  );
}
