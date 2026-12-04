/**
 * 工作流子路由 —— 用 URL hash 承载「列表 / 编辑器 / 运行详情」三态。
 *
 * 为什么不用 react-router：整个控制台本来就没有路由（页签切换靠 App.tsx 的
 * TabKey），为三个页面引入一整套路由库收益不抵依赖成本。hash 路由的
 * 好处是刷新页面、复制链接、浏览器前进后退都能正确回到对应视图。
 */
import { useEffect, useState } from 'react';

export type WorkflowRoute =
  | { kind: 'list' }
  | { kind: 'templates' }
  | { kind: 'editor'; workflowId: string }
  | { kind: 'run'; workflowId: string; runId: string };

/**
 * 解析 hash —— 形如 `#/workflows`、`#/workflows/templates`、
 * `#/workflows/<id>`、`#/workflows/<id>/runs/<runId>`。
 *
 * `templates` 是保留字：它必须排在「把第二段当工作流 id」之前判断，
 * 否则模板市场页会被当成一个 id 叫 templates 的工作流。
 */
export function parseWorkflowHash(hash: string): WorkflowRoute {
  const path = hash.replace(/^#/, '').replace(/^\/+/, '');
  const parts = path.split('/').filter((item) => item.length > 0);
  if (parts[0] !== 'workflows' || !parts[1]) return { kind: 'list' };
  if (parts[1] === 'templates') return { kind: 'templates' };
  try {
    const workflowId = decodeURIComponent(parts[1]);
    if (parts[2] === 'runs' && parts[3]) {
      return { kind: 'run', workflowId, runId: decodeURIComponent(parts[3]) };
    }
    return { kind: 'editor', workflowId };
  } catch {
    return { kind: 'list' };
  }
}

/** 生成 hash 字符串。 */
export function workflowHref(route: WorkflowRoute): string {
  if (route.kind === 'list') return '#/workflows';
  if (route.kind === 'templates') return '#/workflows/templates';
  if (route.kind === 'editor') return `#/workflows/${encodeURIComponent(route.workflowId)}`;
  return `#/workflows/${encodeURIComponent(route.workflowId)}/runs/${encodeURIComponent(route.runId)}`;
}

/** 跳转到指定视图。 */
export function navigateWorkflow(route: WorkflowRoute): void {
  const next = workflowHref(route);
  if (window.location.hash === next) return;
  window.location.hash = next;
}

/** 订阅当前 hash 对应的工作流视图。 */
export function useWorkflowRoute(): WorkflowRoute {
  const [route, setRoute] = useState<WorkflowRoute>(() => parseWorkflowHash(window.location.hash));
  useEffect(() => {
    const onChange = (): void => setRoute(parseWorkflowHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
