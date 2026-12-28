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
