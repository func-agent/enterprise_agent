/**
 * 知识库领域 API（从 api.ts 拆出；通过 api.ts 再导出保持既有导入不变）。
 */
import {
  GATEWAY_URL,
  request,
  requestRaw,
  ApiError,
  getToken,
  extractError
} from './http';
import type { KnowledgeDoc, KnowledgeDocVersionDetail, KnowledgeDocVersionSummary, KnowledgeSearchResult, KnowledgeSummary, KnowledgeWriteTicket } from '../types';

/* ------------------------------------------------------------------ *
 * 知识库
 * ------------------------------------------------------------------ */

/** 知识库文档列表（按当前身份的部门与密级过滤） */
export interface KnowledgeListPage {
  data: KnowledgeSummary[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
}

export async function listKnowledgeDocs(
  filter: {
    deptId?: string;
    sensitivity?: string;
    q?: string;
    effectiveAfter?: string;
    effectiveBefore?: string;
    sort?: 'updatedAt' | 'effectiveDate' | 'title';
    order?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  } = {},
  signal?: AbortSignal,
): Promise<KnowledgeListPage> {
  const query = new URLSearchParams();
  if (filter.deptId) query.set('dept_id', filter.deptId);
  if (filter.sensitivity) query.set('sensitivity', filter.sensitivity);
  if (filter.q) query.set('q', filter.q);
  if (filter.effectiveAfter) query.set('effectiveAfter', filter.effectiveAfter);
  if (filter.effectiveBefore) query.set('effectiveBefore', filter.effectiveBefore);
  if (filter.sort) query.set('sort', filter.sort);
  if (filter.order) query.set('order', filter.order);
  query.set('page', String(filter.page ?? 1));
  query.set('pageSize', String(filter.pageSize ?? 50));
  return request<KnowledgeListPage>(GATEWAY_URL, `/v1/knowledge/docs?${query.toString()}`, { signal });
}

/** 知识库文档详情（includeChunks=true 时一并取父块，PDF 详情按节/页预览用） */
export async function getKnowledgeDoc(
  id: string,
  options: { includeChunks?: boolean; signal?: AbortSignal } = {},
): Promise<KnowledgeDoc> {
  const query = options.includeChunks ? '?chunks=1' : '';
  const payload = await request<{ data: KnowledgeDoc }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}${query}`,
    { signal: options.signal },
  );
  return payload.data;
}

/** 列出知识库文档的历史版本（覆盖写入前的快照） */
export async function listKnowledgeDocVersions(id: string, signal?: AbortSignal): Promise<KnowledgeDocVersionSummary[]> {
  const payload = await request<{ data: KnowledgeDocVersionSummary[] }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}/versions`,
    { signal },
  );
  return payload.data;
}

/** 取某个历史版本的内容快照（用于版本对比） */
export async function getKnowledgeDocVersion(
  id: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<KnowledgeDocVersionDetail> {
  const payload = await request<{ data: KnowledgeDocVersionDetail }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}`,
    { signal },
  );
  return payload.data;
}

/** 回滚知识库文档到历史版本（审批制：返回审批单，通过后才生效） */
export async function restoreKnowledgeDocVersion(
  id: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<KnowledgeWriteTicket> {
  const payload = await request<{ data: KnowledgeWriteTicket }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`,
    { method: 'POST', signal },
  );
  return payload.data;
}

/** 批量重索引知识库文档（内部索引刷新，不走审批；返回逐篇结果） */
export async function batchReindexKnowledgeDocs(
  ids: string[],
  signal?: AbortSignal,
): Promise<{ total: number; reindexed: number; failed: number; results: Array<{ id: string; ok: boolean; error?: string }> }> {
  const payload = await request<{
    data: { total: number; reindexed: number; failed: number; results: Array<{ id: string; ok: boolean; error?: string }> };
  }>(GATEWAY_URL, '/v1/knowledge/batch/reindex', { method: 'POST', body: { ids }, signal });
  return payload.data;
}

/** 服务端批量审批（一次请求处理多张待审批单，返回逐项结果） */
export async function batchDecideApprovals(
  ids: string[],
  decision: 'approved' | 'rejected',
  comment?: string,
  signal?: AbortSignal,
): Promise<{
  total: number;
  decided: number;
  failed: number;
  results: Array<{ id: string; ok: boolean; status?: string; error?: string }>;
}> {
  const payload = await request<{
    data: { total: number; decided: number; failed: number; results: Array<{ id: string; ok: boolean; status?: string; error?: string }> };
  }>(GATEWAY_URL, '/v1/admin/approvals/batch-decide', {
    method: 'POST',
    body: { ids, decision, ...(comment ? { comment } : {}) },
    signal,
  });
  return payload.data;
}

/** 服务端批量删除知识库文档（为每个可见文档生成删除审批单） */
export async function batchDeleteKnowledgeDocs(
  ids: string[],
  signal?: AbortSignal,
): Promise<{
  total: number;
  created: number;
  failed: number;
  results: Array<{ id: string; ok: boolean; approvalId?: string; error?: string }>;
}> {
  const payload = await request<{
    data: { total: number; created: number; failed: number; results: Array<{ id: string; ok: boolean; approvalId?: string; error?: string }> };
  }>(GATEWAY_URL, '/v1/knowledge/batch/delete', { method: 'POST', body: { ids }, signal });
  return payload.data;
}

/** 取原 PDF 二进制（权限同详情；用于详情页「查看原 PDF」） */
export async function getKnowledgePdfBlob(id: string, signal?: AbortSignal): Promise<Blob> {
  return requestRaw<Blob>(GATEWAY_URL, `/v1/knowledge/docs/${encodeURIComponent(id)}/pdf`, {
    responseType: 'blob',
    signal,
  });
}

/** 取原件二进制（PDF / Word / Excel / PPT；网关以 attachment + nosniff 返回） */
export async function getKnowledgeSourceBlob(id: string, signal?: AbortSignal): Promise<Blob> {
  return requestRaw<Blob>(GATEWAY_URL, `/v1/knowledge/docs/${encodeURIComponent(id)}/source`, {
    responseType: 'blob',
    signal,
  });
}

/** 取某页原图 PNG（权限同详情；用于详情页按页查看原图） */
export async function getKnowledgePageImageBlob(
  id: string,
  pageNo: number,
  signal?: AbortSignal,
): Promise<Blob> {
  return requestRaw<Blob>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}/pages/${pageNo}`,
    { responseType: 'blob', signal },
  );
}

/** 解析型文档上传摘要（PDF / Office 上传接口返回） */
export interface KnowledgePdfUploadTicket extends KnowledgeWriteTicket {
  stagingId: string;
  docId: string;
  pageCount: number;
  chunkCount: number;
  charCount: number;
  parseQuality: 'ok' | 'low';
  warnings: string[];
  sourceType?: 'pdf' | 'docx' | 'xlsx' | 'pptx';
}

/** 解析型文档上传元信息 */
export interface KnowledgeParsedUploadMeta {
  name: string;
  title: string;
  deptId: string;
  sensitivity: string;
  /** 文档版本（可选，如 v2.1 / 2026修订版） */
  docVersion?: string;
  /** 生效日期（可选，YYYY-MM-DD；检索时可据此过滤） */
  effectiveDate?: string;
  /** 上传进度回调（0–100，XMLHttpRequest.upload.onprogress） */
  onProgress?: (percent: number) => void;
}

/** 上传二进制并回报进度/支持取消（XHR 才能拿到 upload.onprogress）。 */
function uploadRawWithProgress<T>(
  path: string,
  body: BodyInit,
  options: { onProgress?: (percent: number) => void; signal?: AbortSignal } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${GATEWAY_URL}${path}`);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    const onAbort = (): void => xhr.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanup = (): void => options.signal?.removeEventListener('abort', onAbort);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && options.onProgress) {
        options.onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new ApiError('网络请求失败，请确认网关与 Agent 服务已启动', 0));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.onload = () => {
      cleanup();
      let payload: unknown = xhr.responseText;
      if (xhr.responseText) {
        try {
          payload = JSON.parse(xhr.responseText);
        } catch {
          // keep plain text
        }
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const { message, code } = extractError(payload, xhr.status);
        reject(new ApiError(message, xhr.status, code));
        return;
      }
      resolve(payload as T);
    };
    xhr.send(body as XMLHttpRequestBodyInit | null);
  });
}

async function uploadKnowledgeParsed(
  endpoint: 'pdf' | 'office',
  file: File,
  meta: KnowledgeParsedUploadMeta,
  signal?: AbortSignal,
): Promise<KnowledgePdfUploadTicket> {
  const query = new URLSearchParams({
    name: meta.name,
    title: meta.title,
    deptId: meta.deptId,
    sensitivity: meta.sensitivity,
  });
  if (meta.docVersion?.trim()) query.set('docVersion', meta.docVersion.trim());
  if (meta.effectiveDate?.trim()) query.set('effectiveDate', meta.effectiveDate.trim());
  const payload = await uploadRawWithProgress<{ data: KnowledgePdfUploadTicket }>(
    `/v1/knowledge/${endpoint}?${query.toString()}`,
    file,
    { onProgress: meta.onProgress, signal },
  );
  return payload.data;
}

/**
 * 上传 PDF 到知识库（octet-stream + query 元信息；提交后生成审批单）。
 * 解析失败由网关返回明确错误码（如 pdf_no_text_layer / pdf_encrypted），错误信息为中文。
 */
export async function uploadKnowledgePdf(
  file: File,
  meta: KnowledgeParsedUploadMeta,
  signal?: AbortSignal,
): Promise<KnowledgePdfUploadTicket> {
  return uploadKnowledgeParsed('pdf', file, meta, signal);
}

/**
 * 上传 Word（.docx）/ Excel（.xlsx）/ PPT（.pptx）到知识库（复用 PDF 解析与审批链路）。
 * 解析失败错误码如 office_encrypted / office_legacy_format / office_no_text，错误信息为中文。
 */
export async function uploadKnowledgeOffice(
  file: File,
  meta: KnowledgeParsedUploadMeta,
  signal?: AbortSignal,
): Promise<KnowledgePdfUploadTicket> {
  return uploadKnowledgeParsed('office', file, meta, signal);
}

/** 检索测试 —— 走与 Agent 完全相同的知识检索链路（Infinity 向量 + 全文召回） */
export async function searchKnowledge(
  query: string,
  topK = 5,
  options: { effectiveAfter?: string; effectiveBefore?: string; signal?: AbortSignal } = {},
): Promise<KnowledgeSearchResult> {
  const body: Record<string, unknown> = { query, topK };
  if (options.effectiveAfter?.trim()) body.effectiveAfter = options.effectiveAfter.trim();
  if (options.effectiveBefore?.trim()) body.effectiveBefore = options.effectiveBefore.trim();
  const payload = await request<{ data: KnowledgeSearchResult }>(GATEWAY_URL, '/v1/knowledge/search', {
    method: 'POST',
    body,
    signal: options.signal,
  });
  return payload.data;
}

/**
 * 新增 / 更新知识库文档。
 *
 * 注意：写操作**不直接落库** —— 网关只生成审批单（HTTP 202），
 * 需由另一位有审批权限的人在「审批中心」通过后才真正生效。
 */
export async function createKnowledgeDoc(
  input: { id?: string; title: string; content: string; deptId: string; sensitivity: string },
  signal?: AbortSignal,
): Promise<KnowledgeWriteTicket> {
  const payload = await request<{ data: KnowledgeWriteTicket }>(GATEWAY_URL, '/v1/knowledge/docs', {
    method: 'POST',
    body: input,
    signal,
  });
  return payload.data;
}

/** 删除知识库文档（同为审批制：返回审批单，审批通过后才真正删除） */
export async function deleteKnowledgeDoc(id: string, signal?: AbortSignal): Promise<KnowledgeWriteTicket> {
  const payload = await request<{ data: KnowledgeWriteTicket }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}`,
    { method: 'DELETE', signal },
  );
  return payload.data;
}

