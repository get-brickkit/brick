/*
 * One request's spans on a shared time axis, nested by parent. Pressing a
 * span opens its attributes and any exception it recorded.
 */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { formatDuration, spanDepths, spanKind } from "../format";
import { TraceSummaryCodec } from "../schema";
import { ATTR, SPAN, type TraceSpan } from "../../src/dashboard-protocol";
import { SPAN_BG, SPAN_LABEL } from "./span-style";
import { Badge } from "../ui";

const RUNNING =
  "bg-[image:repeating-linear-gradient(135deg,transparent_0_4px,color-mix(in_oklab,var(--background)_45%,transparent)_4px_8px)]";

const failed = (span: TraceSpan): boolean => span.status === "error";

export const WaterfallMessage = UiSchema.TaggedEnum({
  ClickedSpan: { spanId: Schema.String },
});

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
      ClickedSpan: ({ spanId }) =>
        $.evolve({ open: $.model.open === spanId ? null : spanId }),
    }),
  view: (h, model) => {
    const { trace, now } = h.props;
    const depths = spanDepths([...trace.spans]);
    // A child can outlive the root, for example work finished after the response.
    const finish = Math.max(
      trace.endMs ?? now,
      ...trace.spans.map((span) => span.endMs ?? now),
    );
    const total = Math.max(finish - trace.startMs, 0.001);
    const kinds = [...new Set(trace.spans.map(spanKind))];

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
          trace.spans.some(failed)
            ? h.span
                .class("inline-flex items-center gap-1.5")
                .children(
                  h.i.class("size-2 rounded-[1px] bg-destructive"),
                  "Failed",
                )
            : null,
        ),
      trace.spans.map((span) => {
        const end = span.endMs ?? now;
        const kind = spanKind(span);
        const left = Math.min(
          Math.max(((span.startMs - trace.startMs) / total) * 100, 0),
          99.5,
        );
        const width = Math.min(
          Math.max(((end - span.startMs) / total) * 100, 0.5),
          100 - left,
        );
        const expanded = model.open === span.spanId;
        return h.div.key(span.spanId).children(
          h.button
            .attr("type", "button")
            .attr("aria-expanded", expanded ? "true" : "false")
            .on("click", WaterfallMessage.ClickedSpan({ spanId: span.spanId }))
            .class(
              "group grid min-h-7 w-full grid-cols-[minmax(120px,38%)_minmax(0,1fr)_64px] items-center gap-3 text-left",
            )
            .children(
              h.span
                .class(
                  "flex min-w-0 items-center truncate text-[13px] text-muted-foreground group-hover:text-foreground",
                )
                .style({
                  paddingLeft: `${(depths.get(span.spanId) ?? 0) * 14}px`,
                })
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
              h.span
                .class("relative h-3 overflow-hidden bg-border/70")
                .children(
                  h.span
                    .class(
                      "absolute inset-y-0 min-w-0.5 rounded-[1.5px]",
                      failed(span) ? "bg-destructive" : SPAN_BG[kind],
                      span.status === "running" && RUNNING,
                    )
                    .style({ left: `${left}%`, width: `${width}%` }),
                ),
              h.span
                .class("text-right text-xs text-muted-foreground tabular-nums")
                .children(
                  formatDuration(
                    span.endMs === undefined
                      ? undefined
                      : span.endMs - span.startMs,
                  ),
                ),
            ),
          expanded ? spanDetails(h, span) : null,
        );
      }),
      trace.truncated
        ? Badge(h, "outline")
            .class("mt-2 self-start")
            .children("Some spans were dropped")
        : null,
    );
  },
});
