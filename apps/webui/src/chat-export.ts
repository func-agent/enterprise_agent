/**
 * 会话导出纯函数（ChatPage 调用；无 DOM 依赖，便于单测）。
 */
import type { AgentMessage, SessionSummary } from './types';

export interface SessionExportMeta {
  id: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  exportedAt?: string;
}

const ROLE_LABELS: Record<AgentMessage['role'], string> = {
  user: '用户',
  assistant: '助手',
  system: '系统',
  tool: '工具',
};

export function buildSessionMarkdown(meta: SessionExportMeta, messages: AgentMessage[]): string {
  const title = meta.title?.trim() || `会话 ${meta.id}`;
  const lines: string[] = [
    `# ${title}`,
    '',
    `- 会话 ID：${meta.id}`,
  ];
  if (meta.createdAt) lines.push(`- 创建时间：${meta.createdAt}`);
  if (meta.updatedAt) lines.push(`- 更新时间：${meta.updatedAt}`);
  lines.push(`- 导出时间：${meta.exportedAt ?? new Date().toISOString()}`, '', '---', '');
  if (messages.length === 0) {
    lines.push('_（暂无消息）_', '');
    return lines.join('\n');
  }
  for (const message of messages) {
    const role = ROLE_LABELS[message.role] ?? message.role;
    const time = message.createdAt ? ` · ${message.createdAt}` : '';
    lines.push(`## ${role}${time}`, '', message.content || ' ', '');
    if (message.traceId) lines.push(`> trace_id: ${message.traceId}`, '');
    lines.push('---', '');
  }
  return lines.join('\n');
}

export function buildSessionJson(
  meta: SessionExportMeta,
  messages: AgentMessage[],
  session?: Pick<SessionSummary, 'title' | 'createdAt' | 'updatedAt'>,
): string {
  const exportedAt = meta.exportedAt ?? new Date().toISOString();
  return `${JSON.stringify({
    session: {
      id: meta.id,
      title: meta.title ?? session?.title ?? '',
      createdAt: meta.createdAt ?? session?.createdAt,
      updatedAt: meta.updatedAt ?? session?.updatedAt,
      exportedAt,
    },
    messages: messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
      ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
      ...(message.traceId ? { traceId: message.traceId } : {}),
    })),
  }, null, 2)}\n`;
}

export function sessionExportFilename(meta: SessionExportMeta, ext: 'md' | 'json'): string {
  const base = (meta.title?.trim() || meta.id || 'session')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'session';
  return `${base}.${ext}`;
}
