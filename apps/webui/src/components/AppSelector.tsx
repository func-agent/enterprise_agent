import { Boxes } from 'lucide-react';
import type { AppOption } from '../api';
import { Select } from './ui/select';

/**
 * **应用上下文**选择器（对话页 / 工作流编辑器共用）。
 *
 * 选中的应用会作为 `appId` 传给技能目录/触发规则（`?appId=`）与运行请求
 * （AG-UI `forwardedProps.appId` / 工作流运行 body `appId`）：
 * 应用级绑定的技能只在该应用下出现；不指定应用时只看全局技能。
 */
export function AppSelector({
  apps,
  value,
  loading,
  onChange,
  ariaLabel = '选择应用',
  title = '选择应用上下文：只展示该应用可见的技能（应用级绑定），并作为本次调用的 appId',
  disabled = false,
}: {
  apps: AppOption[];
  value: string;
  loading: boolean;
  onChange: (appId: string) => void;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
}) {
  return (
    <label className="composer-field" title={title}>
      <Boxes className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="sr-only">{ariaLabel}</span>
      <Select
        aria-label={ariaLabel}
        className="h-7 w-auto min-w-0 max-w-36 border-0 bg-transparent px-0 py-0 pr-1 pl-0 text-xs shadow-none focus-visible:ring-0 sm:max-w-52 dark:bg-transparent"
        value={value}
        disabled={loading || disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{loading ? '应用加载中…' : '不指定应用'}</option>
        {apps.map((app) => (
          <option key={app.id} value={app.id}>
            {app.name}
          </option>
        ))}
      </Select>
    </label>
  );
}
