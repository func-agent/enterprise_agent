import type * as React from "react";
import { Search } from "lucide-react";

import { cn } from "../../lib/utils";
import { Input } from "./input";

/**
 * 带搜索图标的输入框 —— **全站唯一写法**。
 *
 * 为什么抽成组件：`Search` 图标绝对定位、`ps-9` 内边距、`aria-label` 三件事必须
 * **同时**出现。少一个就会出现「图标压住输入文字」（没加 `ps-9`）或
 * 「图标抢走可访问名 / 键盘聚焦没有名字」（没给 `aria-label`）。
 * 之前这几页各写一份（有的甚至把图标摆在输入框外面），改一次样式就要改一串页面，
 * 必然漂 —— 所以这里一次锁死。
 *
 * 用法：
 *   <SearchInput value={q} onChange={…} aria-label="搜索标题" placeholder="搜索标题" />
 *
 * `containerClassName` 控制**外层**（图标定位的参照系），`className` 传给真正的 input。
 */
export function SearchInput({
  className,
  containerClassName,
  ...props
}: React.ComponentProps<typeof Input> & { containerClassName?: string }) {
  return (
    <div className={cn("relative min-w-0", containerClassName)}>
      <Search
        className="text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2"
        aria-hidden="true"
      />
      <Input className={cn("ps-9", className)} {...props} />
    </div>
  );
}
