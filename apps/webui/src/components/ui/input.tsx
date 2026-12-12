import type * as React from "react";

import { cn } from "../../lib/utils";

const SHARED_FIELD_CLASS = "border-input selection:bg-primary selection:text-primary-foreground file:text-foreground placeholder:text-muted-foreground dark:bg-input/30 h-9 w-full min-w-0 rounded-md border bg-transparent px-3 py-1 text-base shadow-xs transition-[color,box-shadow] outline-none file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40";

/**
 * 多行输入 —— 与 `Input` **共用同一套字段样式**（`SHARED_FIELD_CLASS`）。
 *
 * 为什么要抽出来：多行文本框的高度、内边距与焦点态跟单行输入不一样，
 * 但边框、圆角、字号、禁用态、非法态必须一致 —— 各页面各写一份类名必然漂移。
 */
const SHARED_TEXTAREA_CLASS = "border-input placeholder:text-muted-foreground dark:bg-input/30 min-h-16 w-full min-w-0 rounded-md border bg-transparent px-3 py-2 text-base shadow-xs transition-[color,box-shadow] outline-none disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(SHARED_FIELD_CLASS, className)}
      {...props}
    />
  );
}

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(SHARED_TEXTAREA_CLASS, className)}
      {...props}
    />
  );
}

export { Input, Textarea, SHARED_FIELD_CLASS, SHARED_TEXTAREA_CLASS };
