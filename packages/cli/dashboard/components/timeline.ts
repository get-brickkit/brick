/*
 * The pieces a detail page is built from: a labelled fact in a list of them,
 * one moment on a timeline, joined to the next by a line, and a stack trace.
 */
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";

export const Fact = <M>(
  h: Html.H<M>,
  options: {
    label: string;
    mono?: boolean;
    content: View.Children<M, never>;
  },
) =>
  h.div
    .class(
      "flex items-baseline justify-between gap-4 border-b px-3 py-2 text-sm last:border-b-0",
    )
    .children(
      h.span.class("shrink-0 text-muted-foreground").children(options.label),
      h.span
        .class(
          "min-w-0 text-right [overflow-wrap:anywhere]",
          options.mono && "font-mono text-xs",
        )
        .children(options.content),
    );

export const Step = <M>(
  h: Html.H<M>,
  options: {
    tone: "muted" | "ok" | "failed";
    title: string;
    aside?: string | undefined;
    content?: View.Children<M, never> | undefined;
  },
) =>
  h.div
    .class(
      "relative pb-3 pl-6 last:pb-0 before:absolute before:top-3 before:bottom-0 before:left-[5px] before:w-px before:bg-border last:before:hidden",
    )
    .children(
      h.i.class(
        "absolute top-1.5 left-0 size-[11px] rounded-full border-2 bg-background",
        options.tone === "ok" && "border-positive bg-positive",
        options.tone === "failed" && "border-destructive bg-destructive",
        options.tone === "muted" && "border-muted-foreground/60",
      ),
      h.div
        .class("flex items-baseline justify-between gap-3 text-sm")
        .children(
          h.span.class("font-medium").children(options.title),
          options.aside
            ? h.span
                .class("text-right text-xs text-muted-foreground tabular-nums")
                .children(options.aside)
            : null,
        ),
      options.content
        ? h.div.class("mt-2 border bg-card").children(options.content)
        : null,
    );

/** A stack trace, folded until it is asked for. `maxHeight` is a class; past it the trace scrolls. */
export const StackTrace = <M>(
  h: Html.H<M>,
  stack: string,
  maxHeight?: string,
) =>
  h.details.children(
    h.summary
      .class("cursor-pointer text-xs text-muted-foreground")
      .children("Stack trace"),
    h.pre
      .class(
        "mt-2 overflow-auto border bg-muted/50 p-3 font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
        maxHeight,
      )
      .children(stack),
  );
