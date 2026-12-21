/**
 * 技能选择器（聊天输入框里的「@ 技能」）。
 *
 * 用户**显式点名**要用哪张做法卡：选中的技能 id 随消息一起下发
 * （`forwardedProps.skills`），agent-core 把它们的**正文**直接拼进本轮系统提示 ——
 * 模型不用自己去目录里发现、自己去取。
 *
 * 与「自动触发」的区别：
 *   · 本组件 = **用户点名**，确定性生效，不需要模型判断；
 *   · `AGENT_SKILL_AUTO_INVOKE` = **模型自选**（注册 `skill.read` 工具）。
 */
import { useMemo, useState } from 'react';
import { BookOpenCheck, Check, ChevronDown, Pin } from 'lucide-react';

import type { SkillSummary } from '../types';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';

/** 一次最多带几张做法卡（正文进系统提示，超过这个量会撑爆上下文）。 */
const MAX_SKILLS = 5;

export function SkillPicker({
  skills,
  selectedIds,
  onChange,
  pinnedIds = [],
  onTogglePin,
  disabled,
}: {
  skills: SkillSummary[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  /** 本会话**常驻**的做法卡（每轮自动带正文，服务端记在会话上）。 */
  pinnedIds?: string[];
  onTogglePin?: (id: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const selected = useMemo(
    () => skills.filter((skill) => selectedIds.includes(skill.id)),
    [skills, selectedIds],
  );

  if (skills.length === 0) return null;

  const toggle = (id: string) => {
    if (selectedIds.includes(id)) {
      onChange(selectedIds.filter((item) => item !== id));
      return;
    }
    if (selectedIds.length >= MAX_SKILLS) return;
    onChange([...selectedIds, id]);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="btn btn-ghost btn-sm min-h-6"
          disabled={disabled}
          aria-label="选择做法卡"
          title="选择做法卡：选中的技能正文会直接进本轮提问"
        >
          <BookOpenCheck className="size-4" aria-hidden="true" />
          <span className="hidden sm:inline">{selected.length > 0 ? `做法卡 ${selected.length}` : '做法卡'}</span>
          <ChevronDown className="size-3.5 opacity-60" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-2">
        <p className="text-muted-foreground px-2 py-1.5 text-xs">
          勾选 = 本轮启用（正文进这一轮）；钉住 = 本会话常驻（每轮都带）。最多 {MAX_SKILLS} 张。
        </p>
        <ul className="max-h-72 overflow-y-auto">
          {skills.map((skill) => {
            const active = selectedIds.includes(skill.id);
            const pinned = pinnedIds.includes(skill.id);
            const full = selectedIds.length >= MAX_SKILLS && !active;
            return (
              <li key={skill.id}>
                <div className="hover:bg-accent flex w-full items-start gap-2 rounded-md px-2 py-1.5">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-start gap-2 text-left disabled:opacity-50"
                    disabled={full}
                    onClick={() => toggle(skill.id)}
                    aria-pressed={active}
                  >
                    <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                      {active ? <Check className="size-4" aria-hidden="true" /> : null}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{skill.name}</span>
                      <span className="text-muted-foreground line-clamp-2 block text-xs">{skill.description}</span>
                    </span>
                  </button>
                  {onTogglePin ? (
                    <button
                      type="button"
                      className={`btn btn-ghost btn-sm min-h-6 shrink-0 ${pinned ? 'text-primary' : 'text-muted-foreground'}`}
                      onClick={() => onTogglePin(skill.id)}
                      aria-pressed={pinned}
                      title={pinned ? '取消本会话常驻' : '本会话常驻（每轮自动带正文）'}
                      aria-label={pinned ? `取消常驻 ${skill.name}` : `常驻 ${skill.name}`}
                    >
                      <Pin className="size-3.5" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
