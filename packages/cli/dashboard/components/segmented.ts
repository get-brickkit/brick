/*
 * A row of outlined options of which one is checked: the time range and the
 * sort order. UI SDK's segmented control keeps the arrow keys, the single tab
 * stop and the ARIA; this draws it the way the dashboard's toggle group always
 * looked.
 */
import type { Html } from "@effect/ui/html";
import { SegmentedControl, SegmentedControlItem } from "../sdk";

export interface SegmentedItem {
  readonly value: string;
  readonly label: string;
  /** A dot before the label: pulsing while this is the live item. */
  readonly dot?: "live" | "idle";
}

/**
 * `value` is the checked item, or `undefined` when none is. Choosing the
 * checked item asks for nothing: a choice here is never empty.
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
  SegmentedControl(h)
    .key(options.key)
    .attr("aria-label", options.label)
    .prop("value", options.value ?? null)
    .on("valuechange", ({ value }) =>
      value === null ? undefined : options.onPick(value),
    )
    .children(
      options.items.map((item) =>
        SegmentedControlItem(h)
          .key(item.value)
          .attr("value", item.value)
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
    );
