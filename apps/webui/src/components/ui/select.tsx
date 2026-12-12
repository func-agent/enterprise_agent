import type * as React from "react";

import { cn } from "../../lib/utils";
import { SHARED_FIELD_CLASS } from "./input";

/**
 * 下拉控件。
 *
 * **可访问名一律走 `aria-label`，不要只靠外层 `<label htmlFor>`** ——
 * `<select>` 的选项文本在 DOM 里属于 label 的子树，label 的**文本内容**
 * 会把所有选项一起带上（读屏名称与 Playwright 的 `getByLabel` 都会对不上）。
 * 可见的 `<label>` 继续保留：它负责视觉呈现与点击聚焦，名字由 aria-label 给。
 */
function Select({ className, ...props }: React.ComponentProps<"select">) {
  return (
    <select
      data-slot="select"
      className={cn(SHARED_FIELD_CLASS, "cursor-pointer disabled:cursor-not-allowed", className)}
      {...props}
    />
  );
}

export { Select };
