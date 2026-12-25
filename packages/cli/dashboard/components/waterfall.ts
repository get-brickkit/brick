/*
 * One request's spans on a shared time axis, nested by parent: UI SDK's
 * waterfall (a treegrid, so the keyboard walks span by span and a screen
 * reader hears each bar's start and length), drawn the dashboard's way.
 * Choosing a span (click, Enter, Space) opens its attributes and any
 * exception it recorded under its row.
 */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import {
  formatDuration,
  spanDuration,
  spanKind,
  type SpanKind,
} from "../format";
import { TraceSummaryCodec } from "../schema";
import { ATTR, SPAN, type TraceSpan } from "../../src/dashboard-protocol";
import {
  Badge,
  Button,
  UiWaterfall,
  UiWaterfallBar,
  UiWaterfallCell,
  UiWaterfallRow,
  UiWaterfallRowHeader,
  type WaterfallItem,
} from "../ui";

/** Fill class for each span type. */
const SPAN_BG: Record<SpanKind, string> = {
  http: "bg-span-request",
  action: "bg-span-action",
  rpc: "bg-span-rpc",
  sql: "bg-span-sql",
  fetch: "bg-span-fetch",
  other: "bg-span-other",
};

const SPAN_LABEL: Record<SpanKind, string> = {
  http: "Request",
  action: "Action",
  rpc: "Service call",
  sql: "SQL",
  fetch: "Outbound HTTP",
  other: "Other",
};

const RUNNING =
  "bg-[image:repeating-linear-gradient(135deg,transparent_0_4px,color-mix(in_oklab,var(--background)_45%,transparent)_4px_8px)]";

const failed = (span: TraceSpan): boolean => span.status === "error";

export const WaterfallMessage = UiSchema.TaggedEnum({
  ChangedSelectedSpan: { spanId: Schema.NullOr(Schema.String) },
});

/**
 * The spans as UI SDK's waterfall wants them: milliseconds from the trace's
 * start, each with the spans it started. A span whose parent is not in the
 * trace is a root, and so is the first span of a parent cycle. Siblings keep
 * the order the trace lists them in.
 */
export function waterfallItems(
  spans: ReadonlyArray<TraceSpan>,
  start: number,
  now: number,
): WaterfallItem[] {
  const ids = new Set(spans.map((span) => span.spanId));
  const children = new Map<string | undefined, TraceSpan[]>();
  for (const span of spans) {
    const parent =
      span.parentSpanId !== undefined && ids.has(span.parentSpanId)
        ? span.parentSpanId
        : undefined;
    children.set(parent, [...(children.get(parent) ?? []), span]);
  }
  // A span is placed once, which also stops a parent cycle from looping.
  const placed = new Set<string>();
  const build = (span: TraceSpan): WaterfallItem => {
    placed.add(span.spanId);
    const kids: WaterfallItem[] = [];
    for (const kid of children.get(span.spanId) ?? [])
      if (!placed.has(kid.spanId)) kids.push(build(kid));
    return {
      value: span.spanId,
      label: span.name,
      start: span.startMs - start,
      duration: Math.max((span.endMs ?? now) - span.startMs, 0),
      ...(kids.length === 0 ? {} : { children: kids }),
    };
  };
  const roots = (children.get(undefined) ?? []).map(build);
  // Spans no root reaches (a parent cycle, a span its own parent) become roots, so none is lost.
  for (const span of spans)
    if (!placed.has(span.spanId)) roots.push(build(span));
  return roots;
}

/** The rows in the order the waterfall reads them: each span before the spans it started. */
export const flattenItems = (
  items: ReadonlyArray<WaterfallItem>,
): WaterfallItem[] =>
  items.flatMap((item) => [item, ...flattenItems(item.children ?? [])]);

const WaterfallDef = Html.component({
  name: "Waterfall",
  props: Schema.Struct({ trace: TraceSummaryCodec, now: Schema.Number }),
  // The span whose details are open.
  model: Schema.Struct({ open: Schema.NullOr(Schema.String) }),
  message: WaterfallMessage,
  restore: false,
});

const spanDetails = WaterfallDef.fragment((h, span: TraceSpan) => {
  const attributes = Object.entries(span.attributes).filter(
    ([, value]) => value !== undefined,
  );
  const exceptions = span.events.filter(
    (event) => event.name === SPAN.exceptionEvent,
  );
  return h.div.class("mb-2 flex flex-col gap-2").children(
    h.dl
      .class(
        "m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-0.5 border bg-muted/50 p-3 font-mono text-xs leading-[18px]",
      )
      .children(
        attributes.map(([key, value]) =>
          h.div
            .key(key)
            .class("contents")
            .children(
              h.dt.class("text-muted-foreground").children(key),
              h.dd
                .class("m-0 [overflow-wrap:anywhere]")
                .children(String(value)),
            ),
        ),
      ),
    exceptions.map((event, index) =>
      h.pre
        .key(String(index))
        .class(
          "m-0 overflow-auto border bg-muted/50 p-3 font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
        )
        .children(
          String(event.attributes[ATTR.exceptionMessage] ?? ""),
          event.attributes[ATTR.exceptionStack]
            ? `\n\n${String(event.attributes[ATTR.exceptionStack])}`
            : "",
        ),
    ),
  );
});

export const Waterfall = WaterfallDef.make({
  init: () => ({ open: null }),
  update: ($, message) =>
    WaterfallMessage.match(message, {
      ChangedSelectedSpan: ({ spanId }) => $.evolve({ open: spanId }),
    }),
  view: (h, model) => {
    const { trace, now } = h.props;
    const spans = [...trace.spans];
    const items = waterfallItems(spans, trace.startMs, now);
    const byId = new Map(spans.map((span) => [span.spanId, span]));
    // A child can outlive the root, for example work finished after the response.
    const finish = Math.max(
      trace.endMs ?? now,
      ...spans.map((span) => span.endMs ?? now),
    );
    const total = Math.max(finish - trace.startMs, 0.001);
    const kinds = [...new Set(spans.map(spanKind))];
    // Every span shows its children: the waterfall is read whole.
    const expanded = flattenItems(items)
      .filter((item) => (item.children?.length ?? 0) > 0)
      .map((item) => item.value);

    return h.div.class("flex flex-col px-4 pt-2 pb-4").children(
      h.div
        .class(
          "mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground",
        )
        .children(
          kinds.map((kind) =>
            h.span
              .key(kind)
              .class("inline-flex items-center gap-1.5")
              .children(
                h.i.class("size-2 rounded-[1px]", SPAN_BG[kind]),
                SPAN_LABEL[kind],
              ),
          ),
          spans.some(failed)
            ? h.span
                .class("inline-flex items-center gap-1.5")
                .children(
                  h.i.class("size-2 rounded-[1px] bg-destructive"),
                  "Failed",
                )
            : null,
        ),
      UiWaterfall(h)
        .attr("aria-label", "Spans")
        .class("flex flex-col")
        .prop("items", items)
        .prop("range", [0, total])
        .prop("expanded", expanded)
        .prop("value", model.open)
        .on("valuechange", ({ value }) =>
          WaterfallMessage.ChangedSelectedSpan({ spanId: value }),
        )
        .children(
          flattenItems(items).flatMap((item) => {
            const span = byId.get(item.value)!;
            const kind = spanKind(span);
            const open = model.open === span.spanId;
            return [
              UiWaterfallRow(h)
                .key(span.spanId)
                .attr("value", span.spanId)
                .class(
                  "group grid min-h-7 w-full cursor-default grid-cols-[minmax(120px,38%)_minmax(0,1fr)_64px] items-center gap-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                )
                .children(
                  UiWaterfallRowHeader(h)
                    .class(
                      "flex min-w-0 items-center truncate pl-[calc((var(--waterfall-level,1)-1)*14px)] text-[13px] text-muted-foreground group-hover:text-foreground data-selected:text-foreground",
                    )
                    .attr(
                      "title",
                      String(span.attributes[ATTR.dbStatement] ?? span.name),
                    )
                    .children(
                      h.i.class(
                        "mr-2 size-2 shrink-0 rounded-[1px]",
                        failed(span) ? "bg-destructive" : SPAN_BG[kind],
                      ),
                      h.span.class("truncate").children(span.name),
                    ),
                  UiWaterfallBar(h)
                    .class("relative block h-3 overflow-hidden bg-border/70")
                    .children(
                      h.span.class(
                        "absolute inset-y-0 left-(--waterfall-start) w-(--waterfall-size) min-w-0.5 rounded-[1.5px]",
                        failed(span) ? "bg-destructive" : SPAN_BG[kind],
                        span.status === "running" && RUNNING,
                      ),
                    ),
                  UiWaterfallCell(h)
                    .class(
                      "text-right text-xs text-muted-foreground tabular-nums",
                    )
                    .children(formatDuration(spanDuration(span))),
                ),
              open
                ? h.div
                    .key(`${span.spanId}:details`)
                    .class("flex flex-col gap-1")
                    .children(
                      spanDetails(h, span),
                      Button(h, { variant: "ghost", size: "xs" })
                        .class("mb-2 self-start")
                        .on(
                          "click",
                          WaterfallMessage.ChangedSelectedSpan({
                            spanId: null,
                          }),
                        )
                        .children("Hide details"),
                    )
                : null,
            ];
          }),
        ),
      trace.truncated
        ? Badge(h, "outline")
            .class("mt-2 self-start")
            .children("Some spans were dropped")
        : null,
    );
  },
});
