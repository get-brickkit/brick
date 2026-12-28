import type * as React from "react";
import { cn } from "cn";

import { knot } from "@/lib/brand";

/** The angular knot. In a link under the pointer, its two pieces open once and spring shut. */
export function LogoMark({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <svg
      viewBox="0 0 1254 1254"
      width={36}
      height={36}
      fill="currentColor"
      aria-hidden="true"
      className={cn("brick-logo", className)}
      {...props}
      data-icon=""
    >
      <path d={knot.left} />
      <path d={knot.right} />
    </svg>
  );
}

export function Wordmark({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2.5 text-xl font-semibold tracking-tight",
        className,
      )}
      {...props}
    >
      <LogoMark className="size-9 shrink-0" />
      <span>brick</span>
    </span>
  );
}
