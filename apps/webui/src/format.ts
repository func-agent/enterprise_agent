import type { KnowledgeSourceType } from './types';

/** 展示层格式化工具 */

const ROLE_LABEL: Record<string, string> = {
  employee: '员工',
  manager: '主管',
  admin: '管理员',
  'platform-admin': '平台管理员',
};

const SENSITIVITY_LABEL: Record<string, string> = {
  public: '公开',
  internal: '内部',
  confidential: '机密',
};

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role;
}

export function sensitivityLabel(level: string): string {
  return SENSITIVITY_LABEL[level] ?? level;
}

const APPROVAL_STATUS_LABEL: Record<string, string> = {
  pending: '待审批',
  approved: '已批准',
  executed: '已执行',
  rejected: '已驳回',
  cancelled: '已取消',
  expired: '已过期',
};

/** 审批状态统一中文展示（与审批中心筛选按钮一致） */
export function approvalStatusLabel(status: string): string {
  return APPROVAL_STATUS_LABEL[status] ?? status;
}

const AUDIT_STATUS_LABEL: Record<string, string> = {
  ok: '成功',
  error: '失败',
  blocked: '已拦截',
};

/** 审计事件状态统一中文展示（与审计页筛选按钮一致） */
export function auditStatusLabel(status: string): string {
  return AUDIT_STATUS_LABEL[status] ?? approvalStatusLabel(status);
}

/**
 * 密级 → 徽标色调。**严重度必须单调**：越敏感越显眼。
 *
 * 为什么 public 才是 neutral、internal 是 primary、confidential 是 error：
 * 早先三页各判各的 —— 工具页 confidential 用 error、用户页用 warning、
 * 知识页用 warning，同一密级在不同页面颜色不一样；收口时若照搬某一页，
 * 就会出现「internal 是强调色、confidential 只是警告色」的倒挂。
 * 这里按严重度排：error（confidential）> primary（internal）> neutral（public）。
 */
export function sensitivityTone(level: string): 'neutral' | 'primary' | 'warning' | 'error' {
  if (level === 'confidential') return 'error';
  if (level === 'public') return 'neutral';
  return 'primary';
}

/**
 * 统一时间展示格式：yyyy-MM-dd HH:mm:ss（浏览器本地时区）。
 *
 * 全站唯一的时间格式化实现：不再区分「相对时间」「时间列」「绝对时间」，
 * 所有界面上的时间戳都用这一格式渲染，避免同一页面出现多种时间样式。
 */
export function formatDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}:${pad(d.getSeconds())}`;
}

/**
 * 本地时间文本 → ISO 字符串（UTC）。
 *
 * 输入格式固定为 `YYYY-MM-DD HH:mm`（`T` 分隔也认）—— 与审计页时间框
 * 声明的 `pattern` 一致。**按本地时区**解释：用户填的是本地时间。
 *
 * 解析不出来时返回 undefined，调用方**必须显式提示**「该条件未生效」，
 * 不能静默当成「不过滤」—— 否则用户以为筛过了，看到的却是全量。
 *
 * 之所以自己拼 `Date` 而不是 `new Date(text)`：`new Date('2026-12-12')`
 * 按规范当成 UTC 零点，和其余「本地时间」输入混在一起会出现 8 小时的偏差；
 * 而且 `'2026-13-45'` 会被 Date 滚成下一年，看起来像个合法日期。
 */
export type ParsedSourceType = Exclude<KnowledgeSourceType, 'text'>;

export const PARSED_SOURCE_LABEL: Record<ParsedSourceType, string> = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PPT',
};

export const PARSED_SOURCE_UNIT: Record<ParsedSourceType, string> = {
  pdf: '页',
  docx: '页',
  xlsx: '表',
  pptx: '页',
};

export const PARSED_SOURCE_COUNT_LABEL: Record<ParsedSourceType, string> = {
  pdf: '页数 / 分块数',
  docx: '页数 / 分块数',
  xlsx: '工作表数 / 分块数',
  pptx: '幻灯片数 / 分块数',
};

export const PARSED_SOURCE_COUNT_TEXT: Record<ParsedSourceType, (count: number) => string> = {
  pdf: (count) => `${count} 页`,
  docx: (count) => `${count} 页`,
  xlsx: (count) => `${count} 个工作表`,
  pptx: (count) => `${count} 张幻灯片`,
};

/** 文件选择器接受的类型：PDF + OOXML（Word / Excel / PPT） */
export const UPLOAD_ACCEPT =
  'application/pdf,.pdf,'
  + 'application/vnd.openxmlformats-officedocument.wordprocessingml.document,.docx,'
  + 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.xlsx,'
  + 'application/vnd.openxmlformats-officedocument.presentationml.presentation,.pptx';

export const UPLOAD_EXTENSION_LABEL = 'PDF / Word（.docx）/ Excel（.xlsx）/ PPT（.pptx）';

export function parsedSourceType(value: string | undefined | null): ParsedSourceType | null {
  return value === 'pdf' || value === 'docx' || value === 'xlsx' || value === 'pptx' ? value : null;
}

export type UploadKind = ParsedSourceType | 'legacy' | 'unsupported';

export function uploadKindOf(fileName: string): UploadKind {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  if (ext === 'pdf' || ext === 'docx' || ext === 'xlsx' || ext === 'pptx') return ext;
  if (ext === 'doc' || ext === 'xls' || ext === 'ppt') return 'legacy';
  return 'unsupported';
}

export function stripUploadExtension(name: string): string {
  return name.replace(/\.(pdf|docx|xlsx|pptx)$/i, '');
}

export function parsedPageLabel(type: ParsedSourceType | null, pageNo: number): string {
  if (type === 'xlsx') return `第 ${pageNo} 个工作表`;
  if (type === 'pptx') return `第 ${pageNo} 张幻灯片`;
  return `第 ${pageNo} 页`;
}


const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

export function localDateTimeToIso(value: string): string | undefined {
  const text = value.trim();
  if (!text) return undefined;
  const matched = LOCAL_DATE_TIME.exec(text);
  if (!matched) return undefined;
  const [year, month, day, hour, minute] = matched.slice(1, 6).map((part) => Number(part));
  const second = matched[6] === undefined ? 0 : Number(matched[6]);
  const date = new Date(year, month - 1, day, hour, minute, second);
  // 溢出检查：'2026-13-45' 会被 Date 滚成下一年，不能当成合法输入
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return undefined;
  }
  return date.toISOString();
}

/** 千分位 */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return value.toLocaleString('zh-CN');
}

/** token 数：超过 1 万显示为「万」 */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value >= 10_000) return `${(value / 10_000).toFixed(2)} 万`;
  return formatNumber(value);
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0 B';
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 'B';
  for (const next of units) {
    if (size < 1024) break;
    size /= 1024;
    unit = next;
  }
  return `${size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${unit}`;
}

/** 美元金额 */
export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return '$0.0000';
  if (value > 0 && value < 0.01) return `$${value.toFixed(6)}`;
  return `$${value.toFixed(4)}`;
}

/** 百分比 */
export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return '0%';
  return `${(ratio * 100).toFixed(2)}%`;
}

/** 美化 JSON；非对象则原样返回 */
export function prettyJson(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 截断长文本 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

const APPROVAL_SOURCE_LABEL: Record<string, string> = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PPT',
};

function approvalSourceUnit(sourceType: string): string {
  if (sourceType === 'xlsx') return '工作表';
  if (sourceType === 'pptx') return '张幻灯片';
  return '页';
}

/**
 * 知识库写操作审批的语义摘要 —— 把 raw args 里最容易看漏的元数据
 * （来源类型 / 页数 / 分块 / 版本 / 生效日期 / 来源文件）摊给审批人看。
 * 非知识库工具返回 null，由调用方保留原始参数展示。
 */
export function knowledgeApprovalSummary(
  tool: string,
  args: Record<string, unknown>,
): { title: string; fields: string[] } | null {
  if (!tool.startsWith('knowledge.')) return null;
  if (tool === 'knowledge.upsert_pdf_document') {
    const sourceType = String(args.sourceType ?? 'pdf');
    const label = APPROVAL_SOURCE_LABEL[sourceType] ?? sourceType.toUpperCase();
    const fields: string[] = [];
    if (typeof args.title === 'string' && args.title.trim()) fields.push(`标题：${args.title}`);
    fields.push(`来源：${label}`);
    if (typeof args.deptId === 'string' && args.deptId) fields.push(`归属部门：${args.deptId}`);
    if (typeof args.sensitivity === 'string' && args.sensitivity) fields.push(`密级：${args.sensitivity}`);
    if (typeof args.pageCount === 'number') fields.push(`${approvalSourceUnit(sourceType)}数：${args.pageCount}`);
    if (typeof args.chunkCount === 'number') fields.push(`分块数：${args.chunkCount}`);
    if (typeof args.sourceName === 'string' && args.sourceName) fields.push(`来源文件：${args.sourceName}`);
    if (typeof args.docVersion === 'string' && args.docVersion) fields.push(`版本：${args.docVersion}`);
    if (typeof args.effectiveDate === 'string' && args.effectiveDate) fields.push(`生效日期：${args.effectiveDate}`);
    if (args.parseQuality === 'low') fields.push('解析质量：一般（建议核对正文）');
    return { title: `知识库文档入库（${label}）`, fields };
  }
  if (tool === 'knowledge.upsert_document') {
    const fields: string[] = [];
    if (typeof args.title === 'string' && args.title) fields.push(`标题：${args.title}`);
    if (typeof args.deptId === 'string' && args.deptId) fields.push(`归属部门：${args.deptId}`);
    if (typeof args.sensitivity === 'string' && args.sensitivity) fields.push(`密级：${args.sensitivity}`);
    return { title: '知识库纯文本文档写入', fields };
  }
  if (tool === 'knowledge.delete_document') {
    const fields: string[] = [];
    if (typeof args.title === 'string' && args.title) fields.push(`标题：${args.title}`);
    if (typeof args.id === 'string' && args.id) fields.push(`文档 ID：${args.id}`);
    return { title: '知识库文档删除', fields };
  }
  if (tool === 'knowledge.reindex_pdf_document') {
    const fields: string[] = [];
    if (typeof args.id === 'string' && args.id) fields.push(`文档 ID：${args.id}`);
    if (typeof args.parser === 'string' && args.parser) fields.push(`解析器：${args.parser}`);
    return { title: '知识库文档重新索引', fields };
  }
  return null;
}

/** 知识库「引用直达」定位目标：命中页码/分块 + 事件序号（重复点击也能触发定位）。 */
export interface KnowledgeFocusTarget {
  pageNo?: number | null;
  chunkId?: string | null;
  sourceType?: KnowledgeSourceType;
  nonce: number;
}

/** 在分块列表里找引用定位目标：优先 chunkId，其次同页码的第一个子块。 */
export function focusChunkIndex(
  chunks: Array<{ id: string; pageNo?: number | null }> | undefined,
  focus: Pick<KnowledgeFocusTarget, 'chunkId' | 'pageNo'> | null | undefined,
): number {
  if (!chunks || !focus) return -1;
  if (focus.chunkId) {
    const byId = chunks.findIndex((chunk) => chunk.id === focus.chunkId);
    if (byId >= 0) return byId;
  }
  if (focus.pageNo != null) {
    return chunks.findIndex((chunk) => chunk.pageNo === focus.pageNo);
  }
  return -1;
}

export interface SearchHighlightSegment {
  text: string;
  match: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 检索命中片段关键词高亮：按空白拆词、忽略大小写匹配，保留原文大小写。 */
export function splitSearchHighlight(text: string, query: string): SearchHighlightSegment[] {
  const terms = [...new Set(query.trim().split(/\s+/).filter((term) => term.length > 0))]
    .sort((a, b) => b.length - a.length);
  if (!text || terms.length === 0) return [{ text, match: false }];
  const pattern = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'gi');
  const segments: SearchHighlightSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) segments.push({ text: text.slice(cursor, index), match: false });
    segments.push({ text: match[0], match: true });
    cursor = index + match[0].length;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), match: false });
  return segments.length > 0 ? segments : [{ text, match: false }];
}
