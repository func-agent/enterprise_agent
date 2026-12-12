import type * as React from "react";

import { cn } from "../../lib/utils";
import { SHARED_FIELD_CLASS } from "./input";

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
