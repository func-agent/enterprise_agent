import { Bot } from 'lucide-react';
import { useAuiState } from '@assistant-ui/react';
import type { VirtualModel } from '../types';
import { Select } from './ui/select';

export function ChatModelSelector({
  models,
  value,
  defaultModel,
  loading,
  onChange,
}: {
  models: VirtualModel[];
  value: string;
  defaultModel: string;
  loading: boolean;
  onChange: (model: string) => void;
}) {
  const running = useAuiState((state) => state.thread.isRunning);
  const selected = models.find((model) => model.id === value);
  const defaultLabel = `缺省${defaultModel ? `（${defaultModel}）` : ''}`;

  return (
    <label
      className="composer-field"
      title={selected?.description ?? '未手动选择时使用服务端缺省模型；实际目标与故障转移以审计 Trace 为准'}
    >
      <Bot className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="sr-only">选择对话模型</span>
      <Select
        aria-label="选择对话模型"
        className="h-7 w-auto min-w-0 max-w-36 border-0 bg-transparent px-0 py-0 pr-1 pl-0 text-xs shadow-none focus-visible:ring-0 sm:max-w-52 dark:bg-transparent"
        value={value}
        disabled={running || loading}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{loading ? '模型加载中…' : defaultLabel}</option>
        {models.map((model) => (
          <option key={model.id} value={model.id} title={model.description}>
            {model.id}
          </option>
        ))}
      </Select>
    </label>
  );
}
