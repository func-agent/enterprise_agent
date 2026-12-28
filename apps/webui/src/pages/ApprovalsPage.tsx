/**
 * 审批中心 —— 人工确认（HITL）工单列表。
 */
import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { ApiError, assignApprovalUsers, decideApproval, errorMessage, listApprovalPage } from '../api';
import type { Approval, Identity } from '../types';
import { ApprovalCard } from '../components/ApprovalCard';
import { approvalStatusLabel } from '../format';
import { EmptyState, ForbiddenNotice, Loading, PageHead, PageShell, CursorPagination, Segmented } from '../components/ui';
import { useToast } from '../components/Toast';
import { useUserNames } from '../useUserNames';

type StatusFilter = 'pending' | 'approved' | 'executed' | 'rejected' | 'cancelled' | 'all';

const FILTERS: { key: StatusFilter; label: string }[] = [
  { key: 'pending', label: approvalStatusLabel('pending') },
  { key: 'approved', label: approvalStatusLabel('approved') },
  { key: 'executed', label: approvalStatusLabel('executed') },
  { key: 'rejected', label: approvalStatusLabel('rejected') },
  { key: 'cancelled', label: approvalStatusLabel('cancelled') },
  { key: 'all', label: '全部' },
];

export function ApprovalsPage({
  identity,
  onUnauthorized,
}: {
  identity: Identity;
  onUnauthorized: () => void;
}) {
  const toast = useToast();
  const [filter, setFilter] = useState<StatusFilter>('pending');
  const [items, setItems] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [hasNext, setHasNext] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const cursor = cursors[page - 1];
  /**
   * 用户名在**列表层**解析一次 —— 卡片各查各的会让一页 N 张卡发 N 次请求，
   * 后端每次都要扫一遍 Keycloak 用户表。
   */
  const userNames = useUserNames(items.flatMap((approval) => [approval.userId, approval.decidedBy]));

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const result = await listApprovalPage(filter, { limit: pageSize, cursor });
      setItems(result.items);
      setHasNext(result.hasNext);
      setNextCursor(result.nextCursor);
      setForbidden(false);
    } catch (err) {
      const message = errorMessage(err);
      // 用 HTTP 状态码判定权限不足，不依赖后端错误文案
      // （文案会随后端调整而变，匹配文案是脆弱的）。
      if (err instanceof ApiError && err.isForbidden) {
        setForbidden(true);
      } else {
        setError(message);
        if (err instanceof ApiError && err.status === 401) onUnauthorized();
      }
    } finally {
      setLoading(false);
    }
  }, [filter, pageSize, cursor, onUnauthorized]);

  useEffect(() => {
    void load();
  }, [load]);

  const resetPages = () => {
    setPage(1);
    setCursors([undefined]);
    setHasNext(false);
    setNextCursor(undefined);
  };
  const goToPage = (target: number) => {
    if (target > page) {
      if (!nextCursor) return;
      setCursors((current) => [...current.slice(0, page), nextCursor]);
    } else {
      setCursors((current) => current.slice(0, target));
    }
    setPage(target);
  };

  /** 补派具名审批人 —— 把「会签但没人能批」的单子救回来，当前运行继续跑完。 */
  const assign = async (id: string, usernames: string[]): Promise<boolean> => {
    setDeciding(id);
    try {
      await assignApprovalUsers(id, usernames);
      toast.push(`已补派 ${usernames.length} 位审批人`, 'success');
      await load();
      return true;
    } catch (err) {
      toast.push(errorMessage(err), 'error');
      return false;
    } finally {
      setDeciding(null);
    }
  };

  const decide = async (id: string, decision: 'approved' | 'rejected', comment?: string): Promise<void> => {
    setDeciding(id);
    try {
      await decideApproval(id, decision, undefined, comment);
      toast.push(decision === 'approved' ? '已批准' : '已驳回', 'success');
      await load();
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setDeciding(null);
    }
  };

  return (
    <PageShell>
      <PageHead
        title="审批中心"
        subtitle="处理敏感工具的人工确认工单。"
        description="批准后，等待中的工具调用继续执行。"
        actions={
          <>
            <Segmented
              items={FILTERS}
              value={filter}
              onChange={(value) => { setFilter(value); resetPages(); }}
            />
            <button type="button" className="btn btn-ghost" onClick={() => void load()}>
              <RefreshCw className="size-4" />刷新
            </button>
          </>
        }
      />

      {forbidden ? <ForbiddenNotice /> : null}
      {error ? (
        <p className="inline-error border-destructive/30 bg-destructive/5 text-destructive mb-4 rounded-lg border px-3 py-2 text-sm">
          {error}
        </p>
      ) : null}
      {loading ? <Loading text="审批列表加载中…" /> : null}

      {!loading && !forbidden && !error ? (
        <>
          {items.length === 0 ? (
            <EmptyState text="暂无审批工单" hint="当 Agent 调用需要人工确认的工具时，工单会出现在这里。" />
          ) : (
            <div className="approval-list grid gap-3 lg:grid-cols-2">
              {items.map((approval) => (
                <ApprovalCard
                  key={approval.id}
                  approval={approval}
                  identity={identity}
                  userNames={userNames}
                  busy={deciding === approval.id}
                  onDecide={(id, decision, comment) => void decide(id, decision, comment)}
                  onAssign={(id, usernames) => assign(id, usernames)}
                />
              ))}
            </div>
          )}
          <CursorPagination
            page={page}
            pageSize={pageSize}
            itemCount={items.length}
            hasNext={hasNext}
            onPageChange={goToPage}
            onPageSizeChange={(value) => { setPageSize(value); resetPages(); }}
            disabled={deciding !== null || loading}
            label="审批列表分页"
          />
        </>
      ) : null}
    </PageShell>
  );
}
