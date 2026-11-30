/*
 * A row of outlined toggle buttons of which one is pressed: the time range and
 * the sort order. The kit's ToggleGroup keeps the arrow keys and the ARIA; this
 * draws it the way the dashboard's toggle group always looked.
 */
import { ToggleGroup } from "@effect/ui-kit";
import type { Html } from "@effect/ui/html";

export interface SegmentedItem {
  readonly value: string;
  readonly label: string;
  /** A dot before the label: pulsing while this is the live item. */
  readonly dot?: "live" | "idle";
}

const ITEM =
  "group/toggle inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-lg border border-input bg-transparent px-2.5 text-sm font-medium whitespace-nowrap transition-all outline-none hover:bg-muted hover:text-foreground focus:z-10 focus-visible:z-10 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-pressed:bg-muted";

/**
 * `value` is the pressed item, or `undefined` when none is. Pressing the
 * pressed item asks for nothing: a choice here is never empty.
 */
export const Segmented = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly value: string | undefined;
    readonly items: ReadonlyArray<SegmentedItem>;
    readonly onPick: (value: string) => M;
  },
) =>
  ToggleGroup(h, {
    key: options.key,
    props: {
      value: options.value === undefined ? [] : [options.value],
      items: options.items.map((item) => ({ value: item.value })),
    },
    onEmit: ({ value }) =>
      value[0] === undefined ? undefined : options.onPick(value[0]),
    view: (toggleGroup) =>
      toggleGroup
        .root(
          h.div
            .attr("aria-label", options.label)
            .class("flex w-fit flex-row items-center gap-2 rounded-lg"),
        )
        .children(
          options.items.map((item) =>
            toggleGroup
              .item({
                element: h.button.key(item.value).class(ITEM),
                value: item.value,
              })
              .children(
                item.dot === undefined
                  ? null
                  : h.i.class(
                      "size-1.5 rounded-full",
                      item.dot === "live"
                        ? "animate-pulse bg-positive"
                        : "bg-muted-foreground/60",
                    ),
                item.label,
              ),
          ),
        ),
  });
