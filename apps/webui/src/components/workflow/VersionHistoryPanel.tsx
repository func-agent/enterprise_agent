import { useEffect, useMemo, useState } from 'react';
import { copyVersion, exportWorkflowDefinition, listVersions, setWorkflowDisabled } from '../../workflow/api';
import type { WorkflowDefinition, WorkflowVersion } from '../../workflow/types';
import { ErrorNotice } from '../ui';
import { Select } from '../ui/select';
import { errorMessage } from '../../api';

export interface DefinitionNodeDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export function definitionNodeDiff(current: WorkflowDefinition, historical: WorkflowDefinition): DefinitionNodeDiff {
  const currentNodes = new Map(current.nodes.map((node) => [node.id, node]));
  const historicalNodes = new Map(historical.nodes.map((node) => [node.id, node]));
  const added = [...currentNodes.keys()].filter((id) => !historicalNodes.has(id));
  const removed = [...historicalNodes.keys()].filter((id) => !currentNodes.has(id));
  const changed = [...currentNodes.keys()].filter((id) => {
    const before = historicalNodes.get(id);
    const after = currentNodes.get(id);
    return before && after && JSON.stringify(before) !== JSON.stringify(after);
  });
  return { added, removed, changed };
}

export function VersionHistoryPanel({
  workflowId,
  currentDefinition,
  disabled,
  canEdit,
  onCopied,
  onDisabledChange,
}: {
  workflowId: string;
  currentDefinition: WorkflowDefinition;
  disabled: boolean;
  canEdit: boolean;
  onCopied: () => void;
  onDisabledChange: () => void;
}) {
  const [versions, setVersions] = useState<WorkflowVersion[]>([]);
  const [selectedVersion, setSelectedVersion] = useState<number>();
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void listVersions(workflowId, { limit: 100 }).then((page) => {
      // 按版本号**倒序**（新 → 旧）：默认选**最新**的一版，
      // 原来取的是排序后的最后一条 = 最早的一版 —— 打开面板看到的是历史，而不是现状。
      const items = [...page.items].sort((a, b) => b.version - a.version);
      setVersions(items);
      setNextCursor(page.nextCursor);
      setSelectedVersion((current) => current ?? items[0]?.version);
    }).catch((err) => setError(errorMessage(err)));
  }, [workflowId]);

  /** 加载更早的版本（首屏只取 100 条，更多要能翻到）。 */
  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await listVersions(workflowId, { limit: 100, cursor: nextCursor });
      setVersions((current) => [...current, ...[...page.items].sort((a, b) => b.version - a.version)]);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const selected = useMemo(
    () => versions.find((version) => version.version === selectedVersion),
    [versions, selectedVersion],
  );
  const diff = selected ? definitionNodeDiff(currentDefinition, selected.definition) : undefined;

  const download = async () => {
    if (!selected) return;
    const definition = await exportWorkflowDefinition(workflowId, selected.version);
    const url = URL.createObjectURL(new Blob([JSON.stringify(definition, null, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `workflow-${workflowId}-v${selected.version}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="mb-4">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="shrink-0 text-xs font-semibold whitespace-nowrap">版本与发布</h2>
        <div className="ml-auto flex items-center gap-1">
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy || !canEdit} onClick={() => {
            setBusy(true);
            void setWorkflowDisabled(workflowId, !disabled)
              .then(onDisabledChange)
              .catch((err) => setError(errorMessage(err)))
              .finally(() => setBusy(false));
          }}>
            {disabled ? '启用' : '停用'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!selected} onClick={() => void download()}>
            导出
          </button>
          {canEdit ? (
            <button type="button" className="btn btn-ghost btn-sm" disabled={!selected || busy} onClick={() => {
              if (!selected) return;
              setBusy(true);
              void copyVersion(workflowId, selected.version)
                .then(onCopied)
                .catch((err) => setError(errorMessage(err)))
                .finally(() => setBusy(false));
            }}>
              复制为草稿
            </button>
          ) : null}
        </div>
      </div>
      <div className="flex flex-col gap-2">
        {error ? <ErrorNotice message={error} /> : null}
        <Select
          aria-label="历史版本"
          value={selectedVersion ?? ''}
          onChange={(event) => setSelectedVersion(Number(event.target.value))}
        >
          {versions.map((version) => (
            <option key={version.version} value={version.version}>
              v{version.version} · {version.status}
            </option>
          ))}
        </Select>
        {selected || nextCursor ? (
          <div className="flex flex-wrap items-center gap-2">
            {selected ? <span className="text-muted-foreground font-mono text-xs">{selected.checksum.slice(0, 12)}</span> : null}
            {nextCursor ? (
              <button type="button" className="btn btn-ghost btn-sm ml-auto" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? '加载中…' : '加载更早的版本'}
              </button>
            ) : null}
          </div>
        ) : null}
        {selected && diff ? (
          <div className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-1 text-xs">
            <span>与当前画布相比：</span>
            <span>新增 {diff.added.length} 个节点{diff.added.length ? `（${diff.added.join('、')}）` : ''}</span>
            <span>删除 {diff.removed.length} 个节点{diff.removed.length ? `（${diff.removed.join('、')}）` : ''}</span>
            <span>配置变化 {diff.changed.length} 个节点{diff.changed.length ? `（${diff.changed.join('、')}）` : ''}</span>
          </div>
        ) : null}
      </div>
    </section>
  );
}
