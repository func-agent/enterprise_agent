/**
 * 知识库 —— 企业文档知识库的管理与检索验证页。
 *
 * 页面数据来自平台主库 knowledge_docs，由 knowledge MCP 服务供 Agent 检索。
 * RAGFlow 是可选独立组件，与本页数据互不相通。
 * 列表与检索按当前身份的部门和密级过滤；新增与删除均需审批后生效。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Eye,
  FileText,
  FileUp,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  ApiError,
  batchDeleteKnowledgeDocs,
  batchReindexKnowledgeDocs,
  createKnowledgeDoc,
  deleteKnowledgeDoc,
  errorMessage,
  isAbortError,
  getKnowledgeDoc,
  getKnowledgeDocVersion,
  listKnowledgeDocVersions,
  restoreKnowledgeDocVersion,
  getKnowledgePageImageBlob,
  getKnowledgePdfBlob,
  getKnowledgeSourceBlob,
  listKnowledgeDocs,
  searchKnowledge,
  uploadKnowledgeOffice,
  uploadKnowledgePdf,
} from '../api';
import type { Identity, KnowledgeDoc, KnowledgeDocVersionSummary, KnowledgeSearchResult, KnowledgeSummary } from '../types';
import { diffLines } from '../library';
import {
  focusChunkIndex,
  formatDateTime,
  parsedPageLabel,
  parsedSourceType,
  PARSED_SOURCE_COUNT_LABEL,
  PARSED_SOURCE_COUNT_TEXT,
  PARSED_SOURCE_LABEL,
  PARSED_SOURCE_UNIT,
  sensitivityTone,
  splitSearchHighlight,
  stripUploadExtension,
  UPLOAD_ACCEPT,
  UPLOAD_EXTENSION_LABEL,
  uploadKindOf,
  type KnowledgeFocusTarget,
} from '../format';
import {
  Badge,
  DetailGrid,
  EmptyState,
  ErrorNotice,
  Loading,
  PageHead,
  PageShell,
  Pagination,
  Panel,
  WarningNotice,
} from '../components/ui';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import { useToast } from '../components/Toast';
import { canViewAdminPages, isIdentityRestricted } from '../permissions';
import { displayUserName, useUserNames } from '../useUserNames';
import { Input, Textarea } from '../components/ui/input';
import { SearchInput } from '../components/ui/search-input';
import { Select } from '../components/ui/select';

const SENSITIVITY_OPTIONS = [
  { key: '', label: '全部密级' },
  { key: 'public', label: '公开' },
  { key: 'internal', label: '内部' },
  { key: 'confidential', label: '机密' },
];

const SENSITIVITY_LABEL: Record<string, string> = {
  public: '公开',
  internal: '内部',
  confidential: '机密',
};

interface UploadQueueItem {
  id: string;
  file: File;
  status: 'pending' | 'uploading' | 'done' | 'error' | 'cancelled';
  progress: number;
  error?: string;
  approvalId?: string;
}

const LIST_SORT_OPTIONS = [
  { key: 'updatedAt:desc', label: '最近更新' },
  { key: 'effectiveDate:desc', label: '生效日期（新→旧）' },
  { key: 'effectiveDate:asc', label: '生效日期（旧→新）' },
  { key: 'title:asc', label: '标题（A→Z）' },
] as const;

type ListSortKey = (typeof LIST_SORT_OPTIONS)[number]['key'];

/** 列表项 Contextual 状态徽标：none 不展示（纯文本/尚未触发） */
function contextualBadge(status: string | undefined): { tone: 'neutral' | 'success' | 'warning' | 'error'; text: string } | null {
  switch (status) {
    case 'running':
      return { tone: 'neutral', text: 'Contextual 生成中' };
    case 'ok':
      return { tone: 'success', text: 'Contextual 已生成' };
    case 'blocked':
      return { tone: 'warning', text: 'Contextual 待刷新' };
    case 'failed':
      return { tone: 'error', text: 'Contextual 失败' };
    default:
      return null;
  }
}


function DocumentDetail({
  selectedId,
  detail,
  loading,
  canWrite,
  ownerName,
  focus,
  versions = [],
  versionCompare,
  versionBusy = false,
  onCompareVersion,
  onCompareVersions,
  onRestoreVersion,
  onCloseVersionCompare,
  onClose,
  onDelete,
}: {
  selectedId: string;
  detail: KnowledgeDoc | null;
  loading: boolean;
  canWrite: boolean;
  ownerName: string;
  focus?: KnowledgeFocusTarget | null;
  versions?: KnowledgeDocVersionSummary[];
  versionCompare?: { leftLabel: string; rightLabel: string; leftContent: string; rightContent: string } | null;
  versionBusy?: boolean;
  onCompareVersion?: (version: KnowledgeDocVersionSummary) => void;
  onCompareVersions?: (leftId: string, rightId: string) => void;
  onRestoreVersion?: (version: KnowledgeDocVersionSummary) => void;
  onCloseVersionCompare?: () => void;
  onClose: () => void;
  onDelete: (doc: KnowledgeDoc) => void;
}) {
  const sourceType = parsedSourceType(detail?.source?.type);
  const matchedChunkIndex = focusChunkIndex(detail?.chunks, focus);
  const [pairLeft, setPairLeft] = useState('current');
  const [pairRight, setPairRight] = useState(versions[0]?.id ?? 'current');
  useEffect(() => {
    if (pairRight === 'current' && versions.length > 0) setPairRight(versions[0]!.id);
    if (pairRight !== 'current' && versions.length > 0 && !versions.some((v) => v.id === pairRight)) {
      setPairRight(versions[0]!.id);
    }
  }, [versions, pairRight]);

  useEffect(() => {
    if (!focus || !detail) return;
    const chunkId = focus.chunkId
      ?? (matchedChunkIndex >= 0 ? detail.chunks?.[matchedChunkIndex]?.id : undefined);
    if (!chunkId) return;
    const target = document.getElementById(`knowledge-chunk-${chunkId}`);
    target?.scrollIntoView({ block: 'nearest' });
  }, [focus, detail, matchedChunkIndex]);

  return (
    <section className="flex flex-col gap-4" aria-label="文档详情" data-detail-for={selectedId}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-semibold">文档详情</span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onClose}
          aria-label="关闭文档详情"
          title="关闭文档详情"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      {loading ? <Loading text="详情加载中…" /> : null}
      {detail ? (
        <>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={sensitivityTone(detail.sensitivity)}>{SENSITIVITY_LABEL[detail.sensitivity] ?? detail.sensitivity}</Badge>
              <span className="text-muted-foreground text-xs">{detail.deptId}</span>
            </div>
            <h2 className="mt-2 text-base leading-snug font-semibold">{detail.title}</h2>
            {focus && (focus.pageNo != null || focus.chunkId) ? (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs" data-focus-notice>
                <Badge tone="primary">引用定位</Badge>
                <span>
                  {focus.pageNo != null
                    ? `已定位到${parsedPageLabel(parsedSourceType(focus.sourceType ?? detail.source?.type), focus.pageNo)}`
                    : '已定位到引用章节'}
                </span>
                {sourceType && sourceType !== 'pdf' ? (
                  <span className="text-muted-foreground">可下载原件查看对应位置</span>
                ) : null}
              </div>
            ) : null}
            {sourceType ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm mt-2"
                onClick={() => {
                  if (sourceType === 'pdf') {
                    void getKnowledgePdfBlob(detail.id)
                      .then((blob) => {
                        const url = URL.createObjectURL(blob);
                        window.open(url, '_blank', 'noopener');
                        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
                      })
                      .catch((err) => window.alert(errorMessage(err)));
                    return;
                  }
                  void getKnowledgeSourceBlob(detail.id)
                    .then((blob) => {
                      const url = URL.createObjectURL(blob);
                      const link = document.createElement('a');
                      link.href = url;
                      link.download = detail.source?.name ?? `document.${sourceType}`;
                      document.body.appendChild(link);
                      link.click();
                      link.remove();
                      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
                    })
                    .catch((err) => window.alert(errorMessage(err)));
                }}
              >
                {sourceType === 'pdf' ? (
                  <FileText className="size-4" aria-hidden="true" />
                ) : (
                  <Download className="size-4" aria-hidden="true" />
                )}
                {sourceType === 'pdf' ? '查看原 PDF' : `下载原文件（${PARSED_SOURCE_LABEL[sourceType]}）`}
              </button>
            ) : null}
          </div>

          {/* 详情字段用共享的 DetailGrid（与审计页行内详情同款），不再自造一套 dl/grid */}
          <DetailGrid>
            <div>
              <span className="detail-label">所有者</span>
              <span>{ownerName}</span>
            </div>
            <div>
              <span className="detail-label">更新时间</span>
              <span>{formatDateTime(detail.updatedAt)}</span>
            </div>
            <div>
              <span className="detail-label">正文长度</span>
              <span>{detail.contentLength} 字</span>
            </div>
            <div>
              <span className="detail-label">文档 ID</span>
              <code className="code-name break-all">{detail.id}</code>
            </div>
            {sourceType && detail.source ? (
              <>
                <div>
                  <span className="detail-label">来源文件</span>
                  <span className="break-all">{detail.source.name ?? '—'}</span>
                </div>
                <div>
                  <span className="detail-label">{PARSED_SOURCE_COUNT_LABEL[sourceType]}</span>
                  <span>
                    {detail.source.pageCount != null ? PARSED_SOURCE_COUNT_TEXT[sourceType](detail.source.pageCount) : '—'}
                    {' / '}{detail.source.chunkCount} 块
                  </span>
                </div>
                <div>
                  <span className="detail-label">解析版本</span>
                  <span className="break-all">{detail.source.parseVersion ?? '—'}</span>
                </div>
                <div>
                  <span className="detail-label">文件大小 / 摘要</span>
                  <span>
                    {detail.source.size ? `${Math.max(1, Math.round(detail.source.size / 1024))} KB` : '—'}
                    {detail.source.sha256 ? ` · ${detail.source.sha256.slice(0, 12)}` : ''}
                  </span>
                </div>
              </>
            ) : null}
            {detail.docVersion || detail.source?.docVersion ? (
              <div>
                <span className="detail-label">文档版本</span>
                <span className="break-all">{detail.docVersion ?? detail.source?.docVersion}</span>
              </div>
            ) : null}
            {detail.effectiveDate || detail.source?.effectiveDate ? (
              <div>
                <span className="detail-label">生效日期</span>
                <span>{detail.effectiveDate ?? detail.source?.effectiveDate}</span>
              </div>
            ) : null}
            {detail.contextual && (detail.contextual.total > 0
              || detail.contextual.status === 'failed'
              || detail.contextual.status === 'blocked') ? (
              <div>
                <span className="detail-label">Contextual 上下文</span>
                <span>
                  {detail.contextual.status === 'failed'
                    ? `生成失败：${detail.contextual.error ?? '未知错误'}`
                    : detail.contextual.status === 'running'
                      ? '后台生成中…'
                      : `${detail.contextual.withContext} / ${detail.contextual.total} 个子块已生成${
                        detail.contextual.status === 'blocked' ? '（索引刷新失败）' : ''
                      }`}
                  {detail.contextual.updatedAt ? ` · ${formatDateTime(detail.contextual.updatedAt)}` : ''}
                </span>
              </div>
            ) : null}
          </DetailGrid>

          {detail.pageImages && detail.pageImages.length > 0 ? (
            <PageImagePreview
              docId={detail.id}
              pages={detail.pageImages}
              focusPageNo={focus?.pageNo ?? null}
              focusNonce={focus?.nonce}
            />
          ) : null}

          {detail.source?.parseQuality === 'low' ? (
            <WarningNotice
              title="解析质量一般"
              message={sourceType && sourceType !== 'pdf'
                ? `该 ${PARSED_SOURCE_LABEL[sourceType]} 文档可能包含复杂表格或文本框，文本抽取顺序可能不完整；请核对正文后再用于检索。`
                : '该 PDF 可能是多栏或复杂版面，文本抽取顺序可能不完整；增强解析（Docling/MinerU）接入后可重新解析提升质量。'}
            />
          ) : null}

          <div>
            <div className="mb-2 flex items-center justify-between gap-3">
              <h3 className="text-xs font-medium">正文</h3>
              <span className="text-muted-foreground text-xs">
                {detail.contentLength} 字{detail.chunks && detail.chunks.length > 0 ? ` · ${detail.chunks.length} 节` : ''}
              </span>
            </div>
            {detail.chunks && detail.chunks.length > 0 ? (
              <div className="flex max-h-96 flex-col gap-2 overflow-y-auto">
                {detail.chunks.map((chunk, index) => (
                  <details
                    key={chunk.id}
                    id={`knowledge-chunk-${chunk.id}`}
                    data-page-no={chunk.pageNo ?? undefined}
                    className={`border-border bg-muted/30 rounded-lg border p-3 ${
                      index === matchedChunkIndex ? 'border-primary/60 ring-primary/30 ring-1' : ''
                    }`}
                    open={index === 0 || index === matchedChunkIndex}
                  >
                    <summary className="text-xs font-medium">
                      {chunk.pageNo ? parsedPageLabel(sourceType, chunk.pageNo) : '正文'}
                      {chunk.sectionPath ? ` · ${chunk.sectionPath}` : ''}
                      {chunk.chunkType === 'table' ? ' · 表格' : ''}
                    </summary>
                    <p className="text-foreground mt-2 text-sm leading-6 whitespace-pre-wrap">{chunk.content}</p>
                  </details>
                ))}
              </div>
            ) : (
              <div className="border-border bg-muted/30 max-h-96 overflow-y-auto rounded-lg border p-3">
                <p className="text-foreground text-sm leading-6 whitespace-pre-wrap">{detail.content}</p>
              </div>
            )}
          </div>

          <div className="border-border rounded-lg border p-3" aria-label="历史版本">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium">历史版本（{versions.length}）</h3>
              {versionCompare && onCloseVersionCompare ? (
                <button type="button" className="btn btn-ghost btn-sm min-h-6" onClick={onCloseVersionCompare}>关闭对比</button>
              ) : null}
            </div>
            {versionCompare ? (
              <div className="border-border bg-muted/20 max-h-64 overflow-auto rounded-md border p-2 text-xs" aria-label="版本对比结果">
                {(() => {
                  const rows = diffLines(versionCompare.leftContent, versionCompare.rightContent);
                  const added = rows.filter((r) => r.type === 'added').length;
                  const removed = rows.filter((r) => r.type === 'removed').length;
                  return (
                    <>
                      <p className="mb-1 font-medium">
                        {versionCompare.leftLabel} → {versionCompare.rightLabel}
                        <span className="text-muted-foreground ms-2 font-normal">（+{added} / -{removed} 行）</span>
                      </p>
                      {rows.map((row, index) => (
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
                      ))}
                    </>
                  );
                })()}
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

          {canWrite ? (
            <button type="button" className="btn btn-ghost btn-sm self-end text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => onDelete(detail)}>
              <Trash2 className="size-4" aria-hidden="true" />删除文档
            </button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/**
 * 原页图片内嵌预览：缩略图 + 翻页（不用开新窗口看 blob）。
 *
 * 每次翻页取一页 blob 并 `createObjectURL`，切换/卸载时 `revokeObjectURL`，
 * 避免长会话里攒下一堆不释放的 blob URL（内存泄漏的经典来源）。
 */
function PageImagePreview({
  docId,
  pages,
  focusPageNo,
  focusNonce,
}: {
  docId: string;
  pages: Array<{ pageNo: number; hasEmbedding: boolean }>;
  focusPageNo?: number | null;
  focusNonce?: number;
}) {
  const [index, setIndex] = useState(0);
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const figureRef = useRef<HTMLElement | null>(null);
  const current = pages[Math.min(index, pages.length - 1)]!;

  // 引用直达：命中带页码时把原页图翻到对应页并滚动到可见区域。
  useEffect(() => {
    if (focusPageNo == null) return;
    const target = pages.findIndex((page) => page.pageNo === focusPageNo);
    if (target >= 0) setIndex(target);
    figureRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focusPageNo, focusNonce, pages]);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setBusy(true);
    setError(null);
    setUrl(null);
    void getKnowledgePageImageBlob(docId, current.pageNo)
      .then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch((err) => {
        if (!active) return;
        setUrl(null);
        setError(errorMessage(err));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [docId, current.pageNo]);

  const move = (delta: number) => {
    setIndex((value) => Math.min(pages.length - 1, Math.max(0, value + delta)));
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground text-xs">原页图片：</span>
        <button
          type="button"
          className="btn btn-ghost btn-sm min-h-6"
          aria-label="上一页原图"
          disabled={index <= 0}
          onClick={() => move(-1)}
        >
          上一页
        </button>
        <span className="text-xs">
          第 {current.pageNo} 页 / 共 {pages.length} 页
          {current.hasEmbedding ? '（已建视觉索引）' : ''}
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-sm min-h-6"
          aria-label="下一页原图"
          disabled={index >= pages.length - 1}
          onClick={() => move(1)}
        >
          下一页
        </button>
      </div>
      <figure ref={figureRef} className="border-border bg-muted/20 w-full max-w-[280px] overflow-hidden rounded-lg border p-2">
        {error ? (
          <p className="text-destructive text-xs" role="alert">{error}</p>
        ) : busy || !url ? (
          <p className="text-muted-foreground text-xs">加载中…</p>
        ) : (
          <img
            src={url}
            alt={`第 ${current.pageNo} 页原图`}
            className="block h-auto w-full rounded"
            loading="lazy"
          />
        )}
        <figcaption className="text-muted-foreground mt-1 text-center text-xs">第 {current.pageNo} 页</figcaption>
      </figure>
    </div>
  );
}

export function KnowledgePage({
  identity,
  onUnauthorized,
  citationRequest,
  onCitationConsumed,
}: {
  identity: Identity;
  onUnauthorized: () => void;
  citationRequest?: { title: string; pageNo: number; nonce: number } | null;
  onCitationConsumed?: () => void;
}) {
  const toast = useToast();
  const canWrite = canViewAdminPages(identity);
  const restricted = isIdentityRestricted(identity);

  const [docs, setDocs] = useState<KnowledgeSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [deptFilter, setDeptFilter] = useState('');
  const [sensFilter, setSensFilter] = useState('');
  const [keyword, setKeyword] = useState('');
  // 列表生效日期区间与排序（与上方「检索验证」的日期过滤相互独立）
  const [listEffectiveAfter, setListEffectiveAfter] = useState('');
  const [listEffectiveBefore, setListEffectiveBefore] = useState('');
  const [listSort, setListSort] = useState<ListSortKey>('updatedAt:desc');
  // 关键词防抖：每键一次列表请求既浪费也会让结果闪动
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedKeyword(keyword), 300);
    return () => window.clearTimeout(timer);
  }, [keyword]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [pagination, setPagination] = useState({ page: 1, pageSize: 10, total: 0, totalPages: 0 });

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedHitKey, setSelectedHitKey] = useState<string | null>(null);
  const [selectedDocIds, setSelectedDocIds] = useState<Set<string>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkReindexing, setBulkReindexing] = useState(false);
  const [detailSource, setDetailSource] = useState<'list' | 'search'>('list');
  const [detail, setDetail] = useState<KnowledgeDoc | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [focusTarget, setFocusTarget] = useState<KnowledgeFocusTarget | null>(null);
  const [detailVersions, setDetailVersions] = useState<KnowledgeDocVersionSummary[]>([]);
  const [versionCompare, setVersionCompare] = useState<{ leftLabel: string; rightLabel: string; leftContent: string; rightContent: string } | null>(null);
  const [versionBusy, setVersionBusy] = useState(false);
  const userNames = useUserNames([detail?.ownerId]);
  const detailRequest = useRef(0);

  const [query, setQuery] = useState('');
  const [effectiveAfter, setEffectiveAfter] = useState('');
  const [effectiveBefore, setEffectiveBefore] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<KnowledgeSearchResult | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [deptId, setDeptId] = useState(identity.dept_id ?? 'dept-general');
  const [sensitivity, setSensitivity] = useState('internal');
  const [submitting, setSubmitting] = useState(false);

  // —— 上传文档对话框（PDF / Word / Excel / PPT 共用）——
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadQueue, setUploadQueue] = useState<UploadQueueItem[]>([]);
  const [uploadDragOver, setUploadDragOver] = useState(false);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadDeptId, setUploadDeptId] = useState(identity.dept_id ?? 'dept-general');
  const [uploadSensitivity, setUploadSensitivity] = useState('internal');
  const [uploadDocVersion, setUploadDocVersion] = useState('');
  const [uploadEffectiveDate, setUploadEffectiveDate] = useState('');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const uploadControllers = useRef(new Map<string, AbortController>());
  const uploadItemSeq = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    const after = listEffectiveAfter.trim();
    const before = listEffectiveBefore.trim();
    if (after && before && after > before) {
      setDocs([]);
      setPagination({ page, pageSize, total: 0, totalPages: 0 });
      setError('列表生效日期起不能晚于生效日期止');
      setLoading(false);
      return;
    }
    const [sortKey, sortOrder] = listSort.split(':') as ['updatedAt' | 'effectiveDate' | 'title', 'asc' | 'desc'];
    try {
      const result = await listKnowledgeDocs({
        deptId: deptFilter || undefined,
        sensitivity: sensFilter || undefined,
        q: debouncedKeyword.trim() || undefined,
        effectiveAfter: after || undefined,
        effectiveBefore: before || undefined,
        sort: sortKey,
        order: sortOrder,
        page,
        pageSize,
      });
      setDocs(result.data);
      setPagination(result.pagination);
      const lastPage = Math.max(1, result.pagination.totalPages);
      if (page > lastPage) setPage(lastPage);
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
    } finally {
      setLoading(false);
    }
  }, [
    deptFilter, sensFilter, debouncedKeyword,
    listEffectiveAfter, listEffectiveBefore, listSort,
    page, pageSize, onUnauthorized,
  ]);

  useEffect(() => {
    void load();
  }, [load]);

  const closeDetail = useCallback((): void => {
    detailRequest.current += 1;
    setSelectedId(null);
    setSelectedHitKey(null);
    setDetail(null);
    setDetailLoading(false);
    setFocusTarget(null);
    setDetailVersions([]);
    setVersionCompare(null);
  }, []);

  useEffect(() => {
    closeDetail();
  }, [
    page, pageSize, deptFilter, sensFilter, keyword,
    listEffectiveAfter, listEffectiveBefore, listSort,
    closeDetail,
  ]);

  const openDetail = useCallback(
    async (
      id: string,
      source: 'list' | 'search' = 'list',
      focus?: { pageNo?: number | null; chunkId?: string | null; sourceType?: KnowledgeFocusTarget['sourceType'] },
    ): Promise<void> => {
      const requestId = ++detailRequest.current;
      setSelectedId(id);
      if (source === 'list') setSelectedHitKey(null);
      setDetailSource(source);
      setFocusTarget(focus ? { ...focus, nonce: Date.now() } : null);
      setDetailLoading(true);
      setDetail(null);
      setDetailVersions([]);
      setVersionCompare(null);
      try {
        const doc = await getKnowledgeDoc(id, { includeChunks: true });
        if (requestId === detailRequest.current) {
          setDetail(doc);
          void listKnowledgeDocVersions(id)
            .then((rows) => { if (requestId === detailRequest.current) setDetailVersions(rows); })
            .catch(() => undefined);
        }
      } catch (err) {
        if (requestId !== detailRequest.current) return;
        toast.push(errorMessage(err), 'error');
        setSelectedId(null);
      } finally {
        if (requestId === detailRequest.current) setDetailLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    if (!citationRequest) return;
    let cancelled = false;
    const consume = (): void => { if (!cancelled) onCitationConsumed?.(); };
    void (async () => {
      try {
        const result = await listKnowledgeDocs({ q: citationRequest.title, pageSize: 5 });
        if (cancelled) return;
        const doc = result.data.find((item) => item.title === citationRequest.title)
          ?? result.data.find((item) => item.title.includes(citationRequest.title));
        if (!doc) {
          toast.push(`未找到引用文档《${citationRequest.title}》或当前身份无权访问`, 'warning');
          consume();
          return;
        }
        await openDetail(doc.id, 'list', { pageNo: citationRequest.pageNo, sourceType: doc.sourceType });
        consume();
      } catch (err) {
        if (!cancelled) {
          toast.push(errorMessage(err), 'error');
          consume();
        }
      }
    })();
    return () => { cancelled = true; };
  }, [citationRequest, openDetail, onCitationConsumed, toast]);

  const runSearch = useCallback(async (): Promise<void> => {
    const q = query.trim();
    if (!q) return;
    const after = effectiveAfter.trim();
    const before = effectiveBefore.trim();
    if (after && before && after > before) {
      setSearchError('生效日期起不能晚于生效日期止');
      setSearchResult(null);
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      setSearchResult(await searchKnowledge(q, 5, {
        effectiveAfter: after || undefined,
        effectiveBefore: before || undefined,
      }));
    } catch (err) {
      setSearchError(errorMessage(err));
      setSearchResult(null);
    } finally {
      setSearching(false);
    }
  }, [query, effectiveAfter, effectiveBefore]);

  const submitCreate = useCallback(async (): Promise<void> => {
    if (!title.trim() || !content.trim()) {
      toast.push('标题与正文均不能为空', 'warning');
      return;
    }
    setSubmitting(true);
    try {
      const ticket = await createKnowledgeDoc({
        title: title.trim(),
        content: content.trim(),
        deptId,
        sensitivity,
      });
      toast.push(`已提交审批（${ticket.approvalId.slice(0, 8)}…），审批通过后生效`, 'success');
      setTitle('');
      setContent('');
      setFormOpen(false);
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setSubmitting(false);
    }
  }, [title, content, deptId, sensitivity, toast]);

  const addUploadFiles = useCallback((files: FileList | File[]): void => {
    const incoming = Array.from(files);
    if (incoming.length === 0) return;
    setUploadError(null);
    setUploadQueue((prev) => {
      const next = [...prev];
      for (const file of incoming) {
        uploadItemSeq.current += 1;
        next.push({
          id: `upload-${Date.now()}-${uploadItemSeq.current}`,
          file,
          status: 'pending',
          progress: 0,
        });
      }
      return next;
    });
    if (incoming.length === 1 && !uploadTitle.trim()) {
      setUploadTitle(stripUploadExtension(incoming[0]!.name));
    } else if (incoming.length > 1) {
      setUploadTitle('');
    }
  }, [uploadTitle]);

  const updateQueueItem = useCallback((id: string, patch: Partial<UploadQueueItem>): void => {
    setUploadQueue((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }, []);

  const cancelUploads = useCallback((): void => {
    for (const controller of uploadControllers.current.values()) controller.abort();
  }, []);

  const submitUpload = useCallback(async (): Promise<void> => {
    if (uploadQueue.length === 0) {
      setUploadError(`请先选择 ${UPLOAD_EXTENSION_LABEL} 文件`);
      return;
    }
    const pending = uploadQueue.filter((item) => item.status === 'pending' || item.status === 'error' || item.status === 'cancelled');
    if (pending.length === 0) {
      setUploadOpen(false);
      setUploadQueue([]);
      return;
    }
    const single = uploadQueue.length === 1;
    const singleTitle = (uploadTitle.trim() || stripUploadExtension(uploadQueue[0]!.file.name)).trim();
    if (single && !singleTitle) {
      setUploadError('标题不能为空');
      return;
    }
    setUploading(true);
    setUploadError(null);
    let failed = 0;
    let cancelledCount = 0;
    try {
      for (const item of pending) {
        const kind = uploadKindOf(item.file.name);
        if (kind === 'legacy') {
          failed += 1;
          updateQueueItem(item.id, { status: 'error', error: '不支持旧版 .doc/.xls/.ppt；请先另存为 .docx / .xlsx / .pptx' });
          continue;
        }
        if (kind === 'unsupported') {
          failed += 1;
          updateQueueItem(item.id, { status: 'error', error: `仅支持 ${UPLOAD_EXTENSION_LABEL} 文件` });
          continue;
        }
        const finalTitle = single ? singleTitle : stripUploadExtension(item.file.name).trim();
        const controller = new AbortController();
        uploadControllers.current.set(item.id, controller);
        updateQueueItem(item.id, { status: 'uploading', progress: 0, error: undefined });
        try {
          const meta = {
            name: item.file.name,
            title: finalTitle || item.file.name,
            deptId: uploadDeptId,
            sensitivity: uploadSensitivity,
            docVersion: uploadDocVersion.trim() || undefined,
            effectiveDate: uploadEffectiveDate.trim() || undefined,
            onProgress: (percent: number) => updateQueueItem(item.id, { progress: percent }),
          };
          const ticket = kind === 'pdf'
            ? await uploadKnowledgePdf(item.file, meta, controller.signal)
            : await uploadKnowledgeOffice(item.file, meta, controller.signal);
          updateQueueItem(item.id, { status: 'done', progress: 100, approvalId: ticket.approvalId });
          toast.push(
            `已提交 ${PARSED_SOURCE_LABEL[kind]} 审批（${ticket.approvalId.slice(0, 8)}…）：${PARSED_SOURCE_COUNT_TEXT[kind](ticket.pageCount)} / ${ticket.chunkCount} 块`,
            'success',
          );
        } catch (err) {
          if (isAbortError(err)) {
            cancelledCount += 1;
            updateQueueItem(item.id, { status: 'cancelled', error: '已取消上传' });
            toast.push(`已取消上传：${item.file.name}`, 'info');
          } else {
            failed += 1;
            updateQueueItem(item.id, { status: 'error', error: errorMessage(err) });
          }
        } finally {
          uploadControllers.current.delete(item.id);
        }
      }
    } finally {
      setUploading(false);
    }
    if (failed === 0 && cancelledCount === 0 && uploadControllers.current.size === 0) {
      setUploadOpen(false);
      setUploadQueue([]);
      setUploadTitle('');
      setUploadDocVersion('');
      setUploadEffectiveDate('');
      return;
    }
    if (failed > 0) setUploadError('部分文件未提交成功，请查看列表中的原因后重试或移除。');
  }, [uploadQueue, uploadTitle, uploadDeptId, uploadSensitivity, uploadDocVersion, uploadEffectiveDate, toast, updateQueueItem]);

  const bulkDelete = useCallback(async (): Promise<void> => {
    const ids = [...selectedDocIds];
    if (ids.length === 0) return;
    if (!window.confirm(`确认为选中的 ${ids.length} 篇文档提交删除审批？\n审批通过后才会真正移除；每篇生成一张审批单。`)) return;
    setBulkDeleting(true);
    try {
      const result = await batchDeleteKnowledgeDocs(ids);
      setSelectedDocIds(new Set());
      if (selectedId && ids.includes(selectedId)) closeDetail();
      toast.push(`批量删除审批：成功提交 ${result.created} 篇${result.failed > 0 ? `，失败 ${result.failed} 篇` : ''}`, result.failed > 0 ? 'warning' : 'success');
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setBulkDeleting(false);
    }
  }, [selectedDocIds, selectedId, closeDetail, toast]);

  const compareVersion = useCallback(async (version: KnowledgeDocVersionSummary): Promise<void> => {
    if (!detail) return;
    setVersionBusy(true);
    try {
      const snapshot = await getKnowledgeDocVersion(detail.id, version.id);
      setVersionCompare({ leftLabel: `v${version.versionNo}`, rightLabel: '当前版本', leftContent: snapshot.content, rightContent: detail.content });
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setVersionBusy(false);
    }
  }, [detail, toast]);

  const compareVersions = useCallback(async (leftId: string, rightId: string): Promise<void> => {
    if (!detail) return;
    setVersionBusy(true);
    try {
      const load = async (id: string): Promise<{ label: string; content: string }> => {
        if (id === 'current') return { label: '当前版本', content: detail.content };
        const version = detailVersions.find((v) => v.id === id);
        const snapshot = await getKnowledgeDocVersion(detail.id, id);
        return { label: version ? `v${version.versionNo}` : id, content: snapshot.content };
      };
      const [left, right] = await Promise.all([load(leftId), load(rightId)]);
      setVersionCompare({ leftLabel: left.label, rightLabel: right.label, leftContent: left.content, rightContent: right.content });
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setVersionBusy(false);
    }
  }, [detail, detailVersions, toast]);

  const restoreVersion = useCallback(async (version: KnowledgeDocVersionSummary): Promise<void> => {
    if (!detail) return;
    if (!window.confirm(`确认把《${detail.title}》回滚到 v${version.versionNo}？\n回滚同样需要审批，通过后才会覆盖当前版本，且当前内容会先保留为新快照。`)) return;
    setVersionBusy(true);
    try {
      const ticket = await restoreKnowledgeDocVersion(detail.id, version.id);
      toast.push(`已提交版本回滚审批（${ticket.approvalId.slice(0, 8)}…）：目标 v${version.versionNo}`, 'success');
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setVersionBusy(false);
    }
  }, [detail, toast]);

  const bulkReindex = useCallback(async (): Promise<void> => {
    const ids = [...selectedDocIds];
    if (ids.length === 0) return;
    setBulkReindexing(true);
    try {
      const result = await batchReindexKnowledgeDocs(ids);
      toast.push(
        `批量重索引：成功 ${result.reindexed} 篇${result.failed > 0 ? `，失败 ${result.failed} 篇` : ''}`,
        result.failed > 0 ? 'warning' : 'success',
      );
      setSelectedDocIds(new Set());
    } catch (err) {
      toast.push(errorMessage(err), 'error');
    } finally {
      setBulkReindexing(false);
    }
  }, [selectedDocIds, toast]);

  const submitDelete = useCallback(
    async (doc: KnowledgeSummary): Promise<void> => {
      if (!window.confirm(`确认删除《${doc.title}》？\n删除同样需要审批，通过后才会真正移除；来源附件与分块索引会一并清理。`)) return;
      try {
        const ticket = await deleteKnowledgeDoc(doc.id);
        toast.push(`已提交删除审批（${ticket.approvalId.slice(0, 8)}…）`, 'success');
        if (selectedId === doc.id) closeDetail();
      } catch (err) {
        toast.push(errorMessage(err), 'error');
      }
    },
    [selectedId, toast, closeDetail],
  );

  const deptOptions = useMemo(() => {
    const set = new Set<string>();
    for (const d of docs) set.add(d.deptId);
    return [...set].sort();
  }, [docs]);

  const hasFilters = Boolean(
    deptFilter || sensFilter || keyword || listEffectiveAfter || listEffectiveBefore,
  );

  const resetFilters = () => {
    setDeptFilter('');
    setSensFilter('');
    setKeyword('');
    setListEffectiveAfter('');
    setListEffectiveBefore('');
    setListSort('updatedAt:desc');
    setPage(1);
  };

  const inlineDetail = (id: string, source: 'list' | 'search') => {
    if (selectedId !== id || detailSource !== source) return null;
    return (
      <DocumentDetail
        selectedId={id}
        detail={detail}
        loading={detailLoading}
        canWrite={canWrite}
        ownerName={detail ? displayUserName(userNames, detail.ownerId) : '—'}
        focus={focusTarget}
        versions={detailVersions}
        versionCompare={versionCompare}
        versionBusy={versionBusy}
        onCompareVersion={(version) => void compareVersion(version)}
        onCompareVersions={(left, right) => void compareVersions(left, right)}
        onRestoreVersion={(version) => void restoreVersion(version)}
        onCloseVersionCompare={() => setVersionCompare(null)}
        onClose={closeDetail}
        onDelete={(doc) => void submitDelete(doc)}
      />
    );
  };

  return (
    <PageShell>
      <PageHead
        title="知识库"
        subtitle="管理知识文档，验证 Agent 检索效果。"
        description="文档按部门与密级隔离，写入与删除需审批。"
        actions={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => void load()}>
              <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} aria-hidden="true" />
              刷新
            </button>
            {canWrite ? (
              <>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => { setUploadError(null); setUploadOpen(true); }}
                >
                  <FileUp className="size-4" aria-hidden="true" />
                  上传文档
                </button>
                <button type="button" className="btn btn-primary" onClick={() => setFormOpen(true)}>
                  <Plus className="size-4" aria-hidden="true" />
                  新增文档
                </button>
              </>
            ) : null}
          </>
        }
      />

      {!canWrite ? (
        <div className="mb-5">
          <WarningNotice
            title={restricted ? '当前为受限只读状态' : '当前为只读状态'}
            message={
              restricted
                ? '身份属性未确认，只能查看当前身份可见范围内的文档。请联系管理员补齐或修正属性后重新登录。'
                : '写入与删除仅限管理员，且须经审批后生效。'
            }
          />
        </div>
      ) : null}

      <Panel title="检索验证" className="mb-5">
        <p className="text-muted-foreground mb-3 text-sm">
          输入问题，快速验证文档能否被 Agent 检索到。RAGFlow 使用独立的数据与界面，与本库不互通。
        </p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <SearchInput
            containerClassName="flex-1"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void runSearch();
            }}
            placeholder="例如：差旅费住宿标准是多少？"
            aria-label="检索问题"
          />
          <button
            type="button"
            className="btn btn-primary sm:min-w-24"
            disabled={searching || !query.trim()}
            onClick={() => void runSearch()}
          >
            <Search className="size-4" aria-hidden="true" />
            {searching ? '检索中…' : '检索'}
          </button>
        </div>
        <div className="mt-2 flex flex-wrap items-end gap-3">
          <label className="text-muted-foreground flex flex-col gap-1 text-xs" htmlFor="knowledge-search-effective-after">
            生效日期起（可选）
            <Input
              id="knowledge-search-effective-after"
              type="date"
              className="h-8 w-40"
              value={effectiveAfter}
              onChange={(e) => setEffectiveAfter(e.target.value)}
            />
          </label>
          <label className="text-muted-foreground flex flex-col gap-1 text-xs" htmlFor="knowledge-search-effective-before">
            生效日期止（可选）
            <Input
              id="knowledge-search-effective-before"
              type="date"
              className="h-8 w-40"
              value={effectiveBefore}
              onChange={(e) => setEffectiveBefore(e.target.value)}
            />
          </label>
          {effectiveAfter || effectiveBefore ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm min-h-6"
              onClick={() => {
                setEffectiveAfter('');
                setEffectiveBefore('');
              }}
            >
              清空日期
            </button>
          ) : null}
        </div>

        {searchError ? <div className="mt-3"><ErrorNotice message={searchError} /></div> : null}

        {searchResult ? (
          <div className="border-border mt-4 border-t pt-4" aria-live="polite">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="text-sm font-medium">检索结果</h2>
              <span className="text-muted-foreground text-xs">
                命中 {searchResult.count} 条
                {effectiveAfter || effectiveBefore
                  ? `（按 ${effectiveAfter || '不限'} ~ ${effectiveBefore || '不限'} 检索时的生效日期过滤）`
                  : ''}
              </span>
            </div>
            {searchResult.hits.length === 0 ? (
              <EmptyState text="未检索到权限范围内的文档" hint="换一个说法试试，或确认文档归属部门与密级。" />
            ) : (
              /* 命中结果与「知识文档」列表同款：.table-wrap + .table，不再用自造的卡片网格 */
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>标题</th>
                      <th>部门</th>
                      <th>密级</th>
                      <th className="text-end">得分</th>
                    </tr>
                  </thead>
                  <tbody>
                    {searchResult.hits.map((hit, hitIndex) => {
                      const hitKey = `${hit.docId}:${hit.chunkId ?? hit.chunkIndex ?? hitIndex}`;
                      const hitSelected = selectedId === hit.docId && detailSource === 'search' && selectedHitKey === hitKey;
                      return (
                      <Fragment key={hitKey}>
                        <tr className={`row-clickable ${hitSelected ? 'row-expanded' : ''}`}>
                          <td>
                            <button
                              type="button"
                              className="max-w-64 text-start font-medium hover:text-primary"
                              onClick={() => {
                                setSelectedHitKey(hitKey);
                                void openDetail(hit.docId, 'search', {
                                  pageNo: hit.pageNo ?? null,
                                  chunkId: hit.chunkId ?? null,
                                  sourceType: hit.sourceType,
                                });
                              }}
                              title={hit.pageNo ? `打开详情并定位到${parsedPageLabel(parsedSourceType(hit.sourceType), hit.pageNo)}` : '打开详情并定位引用'}
                              aria-expanded={hitSelected}
                            >
                              <span className="line-clamp-2">{hit.title}</span>
                            </button>
                            <div className="text-muted-foreground mt-0.5 line-clamp-2 text-xs">
                              {hit.pageNo ? `${parsedPageLabel(parsedSourceType(hit.sourceType), hit.pageNo)} · ` : ''}
                              {hit.sectionPath ? (
                                <>
                                  {splitSearchHighlight(hit.sectionPath, query).map((segment, index) =>
                                    segment.match
                                      ? <mark key={index} className="bg-primary/15 text-foreground rounded px-0.5">{segment.text}</mark>
                                      : <Fragment key={index}>{segment.text}</Fragment>,
                                  )}
                                  {' · '}
                                </>
                              ) : null}
                              {hit.docVersion ? `版本 ${hit.docVersion} · ` : ''}
                              {hit.effectiveDate ? `生效 ${hit.effectiveDate} · ` : ''}
                              {splitSearchHighlight(hit.snippet, query).map((segment, index) =>
                                segment.match
                                  ? <mark key={index} className="bg-primary/15 text-foreground rounded px-0.5">{segment.text}</mark>
                                  : <Fragment key={index}>{segment.text}</Fragment>,
                              )}
                            </div>
                            {hit.context && hit.context !== hit.snippet ? (
                              <details className="text-muted-foreground mt-1 text-xs">
                                <summary className="cursor-pointer">查看父块上下文</summary>
                                <div className="mt-1 line-clamp-4 whitespace-pre-wrap">{hit.context}</div>
                              </details>
                            ) : null}
                          </td>
                          <td className="td-nowrap text-muted-foreground">{hit.deptId}</td>
                          <td>
                            <Badge tone={sensitivityTone(hit.sensitivity)}>
                              {SENSITIVITY_LABEL[hit.sensitivity] ?? hit.sensitivity}
                            </Badge>
                          </td>
                          <td className="td-nowrap text-end tabular-nums">{hit.score}</td>
                        </tr>
                        {hitSelected ? (
                          <tr className="row-detail">
                            <td colSpan={4}>{inlineDetail(hit.docId, 'search')}</td>
                          </tr>
                        ) : null}
                      </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : null}
      </Panel>

      <Panel
          title={
            <span className="flex items-center gap-2">
              <FileText className="text-primary size-4" aria-hidden="true" />
              知识文档
            </span>
          }
          extra={<span className="text-muted-foreground text-xs whitespace-nowrap">共 {pagination.total} 篇</span>}
        >
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <SearchInput
              containerClassName="flex-1 sm:min-w-52"
              value={keyword}
              onChange={(e) => { setKeyword(e.target.value); setPage(1); }}
              placeholder="搜索标题或正文"
              aria-label="关键字过滤"
            />
            <Select
              className="sm:w-36"
              value={deptFilter}
              onChange={(e) => { setDeptFilter(e.target.value); setPage(1); }}
              aria-label="按部门过滤"
            >
              <option value="">全部部门</option>
              {deptOptions.map((d) => <option key={d} value={d}>{d}</option>)}
            </Select>
            <Select
              className="sm:w-32"
              value={sensFilter}
              onChange={(e) => { setSensFilter(e.target.value); setPage(1); }}
              aria-label="按密级过滤"
            >
              {SENSITIVITY_OPTIONS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </Select>
            <Input
              type="date"
              className="w-36"
              aria-label="列表生效日期起（可选）"
              title="生效日期起（列表过滤）"
              value={listEffectiveAfter}
              onChange={(e) => { setListEffectiveAfter(e.target.value); setPage(1); }}
            />
            <Input
              type="date"
              className="w-36"
              aria-label="列表生效日期止（可选）"
              title="生效日期止（列表过滤）"
              value={listEffectiveBefore}
              onChange={(e) => { setListEffectiveBefore(e.target.value); setPage(1); }}
            />
            <Select
              className="sm:w-44"
              value={listSort}
              onChange={(e) => { setListSort(e.target.value as ListSortKey); setPage(1); }}
              aria-label="文档排序方式"
            >
              {LIST_SORT_OPTIONS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </Select>
            {hasFilters ? (
              <button type="button" className="btn btn-ghost" onClick={resetFilters}>重置</button>
            ) : null}
          </div>

          {loading ? <Loading text="文档列表加载中…" /> : null}
          {error ? <ErrorNotice message={error} onRetry={() => void load()} /> : null}

          {!loading && !error ? (
            docs.length === 0 ? (
              <EmptyState
                text={hasFilters ? '没有符合筛选条件的文档' : '当前身份没有可见的知识文档'}
                hint={hasFilters ? '尝试重置筛选条件。' : '文档按部门与密级控制可见范围。'}
              />
            ) : (
              <>
                {canWrite && selectedDocIds.size > 0 ? (
                  <div className="border-border bg-muted/20 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                    <span>已选 {selectedDocIds.size} 篇文档</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm min-h-7"
                        disabled={bulkReindexing || bulkDeleting}
                        onClick={() => void bulkReindex()}
                      >
                        {bulkReindexing ? '重索引中…' : '批量重索引'}
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm min-h-7" onClick={() => setSelectedDocIds(new Set())}>取消选择</button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm min-h-7 text-destructive hover:text-destructive"
                        disabled={bulkDeleting}
                        onClick={() => void bulkDelete()}
                      >
                        {bulkDeleting ? '批量提交中…' : `批量删除（${selectedDocIds.size}）`}
                      </button>
                    </div>
                  </div>
                ) : null}
                {/* 窄屏不再另做一套卡片视图 —— 与资料空间 / 技能 / 审计 / 工具目录页统一：
                    同一张表，窄屏由 .table-wrap 横向滚动。 */}
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        {canWrite ? (
                          <th className="w-8">
                            <input
                              type="checkbox"
                              className="accent-primary"
                              aria-label="全选本页知识文档"
                              checked={docs.length > 0 && docs.every((doc) => selectedDocIds.has(doc.id))}
                              onChange={(event) => setSelectedDocIds(event.target.checked ? new Set(docs.map((doc) => doc.id)) : new Set())}
                            />
                          </th>
                        ) : null}
                        <th>标题</th>
                        <th>部门</th>
                        <th>密级</th>
                        <th>更新时间</th>
                        <th className="text-end">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {docs.map((doc) => (
                        <Fragment key={doc.id}>
                          <tr className={`row-clickable ${selectedId === doc.id && detailSource === 'list' ? 'row-expanded' : ''}`}>
                            {canWrite ? (
                              <td>
                                <input
                                  type="checkbox"
                                  className="accent-primary"
                                  aria-label={`选择文档 ${doc.title}`}
                                  checked={selectedDocIds.has(doc.id)}
                                  onChange={(event) => {
                                    setSelectedDocIds((prev) => {
                                      const next = new Set(prev);
                                      if (event.target.checked) next.add(doc.id);
                                      else next.delete(doc.id);
                                      return next;
                                    });
                                  }}
                                />
                              </td>
                            ) : null}
                            <td>
                              {/* 标题按钮补 `min-h-6`（24px）：单行文字只有 20px 高，够不到触控下限 */}
                              <button type="button" className="max-w-64 min-h-6 text-start font-medium hover:text-primary" onClick={() => void openDetail(doc.id)} aria-expanded={selectedId === doc.id && detailSource === 'list'}>
                                <span className="line-clamp-2">{doc.title}</span>
                              </button>
                              <div className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-1.5 text-xs">
                                {(() => {
                                  const type = parsedSourceType(doc.sourceType);
                                  if (!type) return null;
                                  return (
                                    <Badge tone="neutral">
                                      {PARSED_SOURCE_LABEL[type]} · {doc.pageCount ?? '?'} {PARSED_SOURCE_UNIT[type]}
                                    </Badge>
                                  );
                                })()}
                                {doc.docVersion ? <Badge tone="neutral">版本 {doc.docVersion}</Badge> : null}
                                {doc.effectiveDate ? <Badge tone="neutral">生效 {doc.effectiveDate}</Badge> : null}
                                {(() => {
                                  const badge = contextualBadge(doc.contextualStatus);
                                  return badge ? <Badge tone={badge.tone}>{badge.text}</Badge> : null;
                                })()}
                                <span>{doc.contentLength} 字</span>
                              </div>
                            </td>
                            <td className="text-muted-foreground">{doc.deptId}</td>
                            <td><Badge tone={sensitivityTone(doc.sensitivity)}>{SENSITIVITY_LABEL[doc.sensitivity] ?? doc.sensitivity}</Badge></td>
                            <td className="text-muted-foreground whitespace-nowrap">{formatDateTime(doc.updatedAt)}</td>
                            <td className="text-end">
                              {/* 行内是**纯图标**按钮：图标 14px + py-1 8px = 22px，差 2px 到不了触控下限，
                                  补 `min-h-6`（24px）—— 与资料空间 / 技能 / 用户 / 模型页同一口径。 */}
                              <div className="flex items-center justify-end gap-1">
                                <button type="button" className="btn btn-ghost btn-sm min-h-6" title="查看详情" aria-label={`查看 ${doc.title} 的详情`} onClick={() => void openDetail(doc.id)} aria-expanded={selectedId === doc.id && detailSource === 'list'}>
                                  <Eye className="size-3.5" aria-hidden="true" />
                                </button>
                                {canWrite ? (
                                  <button type="button" className="btn btn-ghost btn-sm min-h-6 text-destructive hover:text-destructive" title="删除文档" aria-label={`删除 ${doc.title}`} onClick={() => void submitDelete(doc)}>
                                    <Trash2 className="size-3.5" aria-hidden="true" />
                                  </button>
                                ) : null}
                              </div>
                          </td>
                        </tr>
                        {selectedId === doc.id && detailSource === 'list' ? (
                          <tr className="row-detail">
                            <td colSpan={canWrite ? 6 : 5}>{inlineDetail(doc.id, 'list')}</td>
                          </tr>
                        ) : null}
                      </Fragment>
                    ))}
                    </tbody>
                  </table>
                </div>

                {/* 分页与资料空间 / 技能页同口径：只在有数据时出现，且与列表同处一个块 */}
                <Pagination
                  page={page}
                  pageSize={pageSize}
                  total={pagination.total}
                  onPageChange={setPage}
                  onPageSizeChange={(value) => { setPageSize(value); setPage(1); }}
                  disabled={loading}
                  label="知识文档分页"
                />
              </>
            )
          ) : null}
      </Panel>

      <Dialog
        open={uploadOpen}
        onOpenChange={(open) => {
          if (uploading) return;
          setUploadOpen(open);
          if (!open) {
            setUploadQueue([]);
            setUploadError(null);
          }
        }}
      >
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl" showCloseButton={!uploading}>
          <DialogHeader>
            <DialogTitle>上传文档</DialogTitle>
            <DialogDescription>
              支持 PDF 与 Word（.docx）/ Excel（.xlsx）/ PPT（.pptx）。提交后生成审批单，审批通过后文档才会生效；解析失败不会产生审批单。
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submitUpload();
            }}
          >
            <div
              className={`border-border rounded-lg border border-dashed p-3 transition-colors ${uploadDragOver ? 'border-primary bg-primary/5' : ''}`}
              onDragOver={(event) => {
                event.preventDefault();
                if (!uploading) setUploadDragOver(true);
              }}
              onDragLeave={() => setUploadDragOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setUploadDragOver(false);
                if (!uploading) addUploadFiles(event.dataTransfer.files);
              }}
            >
              <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-upload-file">
                文档文件（PDF / Word / Excel / PPT，可多选或拖拽到此处）
                <Input
                  id="knowledge-upload-file"
                  type="file"
                  multiple
                  accept={UPLOAD_ACCEPT}
                  aria-label="选择文档文件"
                  disabled={uploading}
                  onChange={(event) => {
                    addUploadFiles(event.target.files ?? []);
                    event.target.value = '';
                  }}
                />
              </label>
              <p className="text-muted-foreground mt-2 text-xs">支持一次选择多个文件，逐个上传并生成审批单；可单独取消正在上传的文件。</p>
            </div>
            {uploadQueue.length > 0 ? (
              <ul className="flex flex-col gap-2" aria-label="待上传文件列表">
                {uploadQueue.map((item) => (
                  <li key={item.id} className="border-border bg-muted/20 rounded-lg border px-3 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {item.file.name}
                        <span className="text-muted-foreground ms-2 font-normal">
                          {Math.max(1, Math.round(item.file.size / 1024))} KB
                        </span>
                      </span>
                      {item.status === 'done' ? (
                        <Badge tone="success">已提交</Badge>
                      ) : item.status === 'uploading' ? (
                        <span className="text-muted-foreground">{item.progress}%</span>
                      ) : item.status === 'error' ? (
                        <Badge tone="error">失败</Badge>
                      ) : item.status === 'cancelled' ? (
                        <Badge tone="neutral">已取消</Badge>
                      ) : (
                        <Badge tone="neutral">待上传</Badge>
                      )}
                      {!uploading && item.status !== 'done' ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm min-h-6"
                          aria-label={`重试 ${item.file.name}`}
                          onClick={() => void submitUpload()}
                        >
                          重试
                        </button>
                      ) : null}
                      {!uploading && item.status !== 'done' ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm min-h-6"
                          aria-label={`移除 ${item.file.name}`}
                          onClick={() => setUploadQueue((prev) => prev.filter((row) => row.id !== item.id))}
                        >
                          <X className="size-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                    {item.status === 'uploading' ? (
                      <div
                        className="bg-muted mt-2 h-1.5 w-full overflow-hidden rounded-full"
                        role="progressbar"
                        aria-label={`${item.file.name} 上传进度`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={item.progress}
                      >
                        <div className="bg-primary h-full transition-all" style={{ width: `${item.progress}%` }} />
                      </div>
                    ) : null}
                    {item.error ? <p className="text-destructive mt-1.5">{item.error}</p> : null}
                    {item.approvalId ? (
                      <p className="text-muted-foreground mt-1.5">审批单号：{item.approvalId}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-upload-title">
              标题（单文件生效，多文件按文件名）
              <Input
                id="knowledge-upload-title"
                value={uploadTitle}
                onChange={(e) => setUploadTitle(e.target.value)}
                placeholder="缺省取文件名"
              />
            </label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-upload-dept">
                归属部门
                <Input
                  id="knowledge-upload-dept"
                  value={uploadDeptId}
                  onChange={(e) => setUploadDeptId(e.target.value)}
                  placeholder="dept-general"
                />
              </label>
              <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-upload-sensitivity">
                密级
                <Select
                  id="knowledge-upload-sensitivity"
                  aria-label="文档密级"
                  value={uploadSensitivity}
                  onChange={(e) => setUploadSensitivity(e.target.value)}
                >
                  {SENSITIVITY_OPTIONS.filter((o) => o.key).map((o) => (
                    <option key={o.key} value={o.key}>{o.label}</option>
                  ))}
                </Select>
              </label>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-upload-version">
                文档版本（可选）
                <Input
                  id="knowledge-upload-version"
                  value={uploadDocVersion}
                  onChange={(e) => setUploadDocVersion(e.target.value)}
                  placeholder="例如 v2.1 / 2026修订版"
                />
              </label>
              <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-upload-effective">
                生效日期（可选）
                <Input
                  id="knowledge-upload-effective"
                  type="date"
                  value={uploadEffectiveDate}
                  onChange={(e) => setUploadEffectiveDate(e.target.value)}
                />
              </label>
            </div>
            {uploadError ? <ErrorNotice message={uploadError} /> : null}
            <DialogFooter className="border-border border-t pt-4">
              {uploading ? (
                <button type="button" className="btn btn-ghost" onClick={cancelUploads}>
                  取消上传
                </button>
              ) : (
                <DialogClose asChild>
                  <button type="button" className="btn btn-ghost">取消</button>
                </DialogClose>
              )}
              <button type="submit" className="btn btn-primary" disabled={uploading || uploadQueue.length === 0}>
                {uploading ? '解析并提交中…' : uploadQueue.length > 1 ? `上传并提交审批（${uploadQueue.length} 个）` : '上传并提交审批'}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 提交中不接受 Esc / 遮罩关闭 —— 与用户页、模型页、工作流页、资料空间页同口径 */}
      <Dialog open={formOpen} onOpenChange={(open) => { if (!submitting) setFormOpen(open); }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl" showCloseButton={!submitting}>
          <DialogHeader>
            <DialogTitle>新增知识文档</DialogTitle>
            <DialogDescription>提交后生成审批单，审批通过后文档才会生效。</DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submitCreate();
            }}
          >
            <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-title">
              标题
              <Input
                id="knowledge-title"

                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：办公用品领用管理办法"
                autoFocus
              />
            </label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-dept">
                归属部门
                <Input
                  id="knowledge-dept"

                  value={deptId}
                  onChange={(e) => setDeptId(e.target.value)}
                  placeholder="dept-general"
                />
              </label>
              <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-sensitivity">
                密级
                <Select
                  id="knowledge-sensitivity"
                  aria-label="密级"

                  value={sensitivity}
                  onChange={(e) => setSensitivity(e.target.value)}
                >
                  {SENSITIVITY_OPTIONS.filter((o) => o.key).map((o) => (
                    <option key={o.key} value={o.key}>{o.label}</option>
                  ))}
                </Select>
              </label>
            </div>
            <label className="flex flex-col gap-1.5 text-xs font-medium" htmlFor="knowledge-content">
              正文
              <Textarea
                id="knowledge-content"
                className="min-h-48 resize-y leading-relaxed"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="输入供 Agent 检索的文档正文"
              />
            </label>
            <DialogFooter className="border-border border-t pt-4">
              <DialogClose asChild>
                <button type="button" className="btn btn-ghost" disabled={submitting}>取消</button>
              </DialogClose>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? '提交中…' : '提交审批'}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
