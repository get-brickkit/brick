/*
 * Requests over time in a short strip, as the log views of hosting dashboards
 * have. Hovering reads out a bucket; dragging across it zooms the list to that
 * time.
 */
import { Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import { formatAxis, formatCount, formatDateTime } from "../format";
import { VolumeBucketCodec } from "../schema";

const TICKS = [0, 1, 2, 3, 4];

const LEGEND = [
  { label: "Succeeded", className: "bg-foreground/80" },
  { label: "Client error", className: "bg-foreground/35" },
  { label: "Server error", className: "bg-destructive" },
];

/** A drag shorter than this share of the strip is a click, not a zoom. */
const MIN_BRUSH = 0.02;

/** What the pointer did on the strip, as a position along it (0 to 1). */
export type TrackEvent =
  | { readonly kind: "pressed" | "moved" | "released"; readonly at: number }
  | { readonly kind: "left" };

/**
 * Follows the pointer over the strip. The strip's own box is read here, on
 * each event, so a resize or a scroll never leaves the positions stale.
 */
export const TrackPointer = Mount.makeStream(
  "TrackPointer",
  { args: { brushable: Schema.Boolean } },
  (node: HTMLElement, args, changes) =>
    Stream.callback<TrackEvent>(
      Effect.fnUntraced(function* (queue) {
        // Only a strip that can be brushed holds on to the pointer through a drag.
        let brushable = args.brushable;
        yield* Effect.forkScoped(
          Stream.runForEach(changes, (next) =>
            Effect.sync(() => void (brushable = next.brushable)),
          ),
        );
        const at = (event: PointerEvent): number => {
          const box = node.getBoundingClientRect();
          return box.width === 0
            ? 0
            : Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
        };
        const listeners = {
          pointerdown: (event: PointerEvent) => {
            if (brushable) node.setPointerCapture(event.pointerId);
            Queue.offerUnsafe(queue, { kind: "pressed", at: at(event) });
          },
          pointermove: (event: PointerEvent) =>
            Queue.offerUnsafe(queue, { kind: "moved", at: at(event) }),
          pointerup: (event: PointerEvent) =>
            Queue.offerUnsafe(queue, { kind: "released", at: at(event) }),
          pointerleave: () => Queue.offerUnsafe(queue, { kind: "left" }),
        };
        for (const [name, listener] of Object.entries(listeners))
          node.addEventListener(name, listener as EventListener);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const [name, listener] of Object.entries(listeners))
              node.removeEventListener(name, listener as EventListener);
          }),
        );
      }),
    ),
);

export const TimelineStripMessage = UiSchema.TaggedEnum({
  PressedStrip: { at: Schema.Number },
  MovedPointer: { at: Schema.Number },
  ReleasedStrip: { at: Schema.Number },
  LeftStrip: {},
});

export const TimelineStripEvents = UiSchema.TaggedEnum({
  Brushed: { from: Schema.Number, to: Schema.Number },
});

export const TimelineStrip = Html.component({
  name: "TimelineStrip",
  props: Schema.Struct({
    buckets: Schema.Array(VolumeBucketCodec),
    from: Schema.Number,
    to: Schema.Number,
    /** Requests matching the filters across the whole window. */
    total: Schema.Number,
    /** Whether dragging zooms; not where the window is the live one. */
    brushable: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** The bucket under the pointer. */
    hover: Schema.NullOr(Schema.Number),
    /** The drag in progress, as positions along the strip. */
    drag: Schema.NullOr(
      Schema.Struct({ start: Schema.Number, end: Schema.Number }),
    ),
  }),
  message: TimelineStripMessage,
  events: TimelineStripEvents,
  restore: false,
}).make({
  init: () => ({ hover: null, drag: null }),
  update: ($, message) => {
    const count = $.props.buckets.length;
    const hoverAt = (at: number) =>
      count > 0 ? Math.min(count - 1, Math.floor(at * count)) : $.model.hover;
    return TimelineStripMessage.match(message, {
      PressedStrip: ({ at }) =>
        $.props.brushable
          ? $.evolve({ drag: { start: at, end: at } })
          : $.model,
      MovedPointer: ({ at }) =>
        $.evolve({
          hover: hoverAt(at),
          drag: $.model.drag && { ...$.model.drag, end: at },
        }),
      ReleasedStrip: ({ at }) => {
        const drag = $.model.drag && { ...$.model.drag, end: at };
        if (!drag || Math.abs(drag.end - drag.start) <= MIN_BRUSH)
          return $.evolve({ drag: null });
        const span = $.props.to - $.props.from;
        return $.evolve({ drag: null }).emit(
          TimelineStripEvents.Brushed({
            from: Math.round(
              $.props.from + Math.min(drag.start, drag.end) * span,
            ),
            to: Math.round(
              $.props.from + Math.max(drag.start, drag.end) * span,
            ),
          }),
        );
      },
      LeftStrip: () => $.evolve({ hover: null }),
    });
  },
  view: (h, model) => {
    const { buckets, from, to, total, brushable } = h.props;
    const max = Math.max(1, ...buckets.map((b) => b.ok + b.client + b.server));
    const span = to - from;
    const hovered = model.hover === null ? undefined : buckets[model.hover];
    const { drag } = model;

    return h.div.class("px-4 pt-3 pb-3").children(
      h.div
        .class(
          "mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1",
        )
        .children(
          h.div
            .class("flex flex-wrap items-baseline gap-x-3")
            .children(
              h.span
                .class("text-sm font-medium tabular-nums")
                .children(`${formatCount(total)} requests`),
              h.div
                .class(
                  "flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground",
                )
                .children(
                  LEGEND.map((item) =>
                    h.span
                      .key(item.label)
                      .class("inline-flex items-center gap-1.5")
                      .children(
                        h.i.class("size-2 rounded-[1px]", item.className),
                        item.label,
                      ),
                  ),
                ),
            ),
          h.span
            .class("text-xs text-muted-foreground tabular-nums")
            .children(
              hovered
                ? `${formatDateTime(hovered.start)} · ${hovered.ok + hovered.client + hovered.server} requests`
                : brushable
                  ? "Drag across the chart to zoom"
                  : "",
            ),
        ),
      h.div
        .class("relative h-14 touch-none select-none")
        .style({ cursor: brushable ? "crosshair" : "default" })
        .onMount(
          TrackPointer({ brushable }).pipe(
            Mount.map((event) => {
              switch (event.kind) {
                case "pressed":
                  return TimelineStripMessage.PressedStrip({ at: event.at });
                case "moved":
                  return TimelineStripMessage.MovedPointer({ at: event.at });
                case "released":
                  return TimelineStripMessage.ReleasedStrip({ at: event.at });
                case "left":
                  return TimelineStripMessage.LeftStrip();
              }
            }),
          ),
        )
        .children(
          h.div.class("absolute inset-0 flex items-end gap-[2px]").children(
            buckets.map((bucket, index) =>
              h.div
                .key(String(bucket.start))
                .class("flex h-full min-w-0 flex-1 flex-col-reverse")
                .attr("data-hover", String(index === model.hover))
                .children(
                  h.div
                    .class("block-bars w-full bg-foreground/80")
                    .style({ height: `${(bucket.ok / max) * 100}%` }),
                  h.div
                    .class("block-bars w-full bg-foreground/35")
                    .style({ height: `${(bucket.client / max) * 100}%` }),
                  h.div
                    .class("block-bars w-full bg-destructive")
                    .style({ height: `${(bucket.server / max) * 100}%` }),
                ),
            ),
            buckets.length === 0
              ? h.div.class("h-px w-full self-end border-t border-dashed")
              : null,
          ),
          model.hover !== null && !drag && buckets.length > 0
            ? h.div
                .class(
                  "pointer-events-none absolute inset-y-0 bg-foreground/10",
                )
                .style({
                  left: `${(model.hover / buckets.length) * 100}%`,
                  width: `${100 / buckets.length}%`,
                })
            : null,
          drag
            ? h.div
                .class(
                  "pointer-events-none absolute inset-y-0 border-x border-foreground/50 bg-foreground/10",
                )
                .style({
                  left: `${Math.min(drag.start, drag.end) * 100}%`,
                  width: `${Math.abs(drag.end - drag.start) * 100}%`,
                })
            : null,
        ),
      h.div
        .class(
          "mt-1 flex justify-between text-xs leading-4 text-muted-foreground tabular-nums",
        )
        .children(
          TICKS.map((tick) =>
            h.span
              .key(String(tick))
              .children(formatAxis(from + (span * tick) / 4, span)),
          ),
        ),
    );
  },
});
