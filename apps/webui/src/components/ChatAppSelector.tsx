import { Boxes } from 'lucide-react';
import type { AppOption } from '../api';
import { Select } from './ui/select';

/**
 * 对话页的**应用上下文**选择器。
 *
 * 选中的应用会随 AG-UI `forwardedProps.appId` 下发，并用于拉技能目录/触发规则：
 * 应用级绑定的技能（`appIds` 非空）只在该应用下出现；不指定应用时只看全局技能。
 */
export function ChatAppSelector({
  apps,
  value,
  loading,
  onChange,
}: {
  apps: AppOption[];
  value: string;
  loading: boolean;
  onChange: (appId: string) => void;
}) {
  return (
    <label
      className="text-muted-foreground flex min-w-0 items-center gap-1.5"
      title="选择应用上下文：只展示该应用可见的技能（应用级绑定），并作为本次调用的 appId"
    >
      <Boxes className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="sr-only">选择应用</span>
      <Select
        aria-label="选择应用"
        className="hover:bg-accent h-8 min-w-0 max-w-40 px-2 text-xs sm:max-w-56"
        value={value}
        disabled={loading}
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
