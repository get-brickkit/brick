/*
 * Tabs in a docs page (`<Tabs items>`, and the code tabs the `npm` fence and
 * `tab="..."` fences make). The page's `Tab` panels are slots: the page draws
 * them with its own `h`, and this component decides which one shows.
 */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Tabs } from "@effect/ui-kit";
import { Schema } from "effect";

/** The most tabs one group shows; a page with more keeps the first ones. */
export const MAX_TABS = 12;
const SLOT_NAMES = Array.from(
  { length: MAX_TABS },
  (_, index) => `panel${index}`,
);

export const DocsTabsMessage = UiSchema.TaggedEnum({
  SelectedTab: { value: Schema.String },
});

export const DocsTabs = Html.component({
  name: "DocsTabs",
  props: Schema.Struct({
    labels: Schema.Array(Schema.String),
    /** The tab shown first, by position. */
    initial: Schema.Number,
  }),
  // The active tab's position, as text (the kit's tabs are named by strings).
  model: Schema.Struct({ value: Schema.String }),
  message: DocsTabsMessage,
  slots: SLOT_NAMES,
  restore: false,
}).make({
  init: ($) => ({
    value: String(Math.min(Math.max($.props.initial, 0), MAX_TABS - 1)),
  }),
  update: ($, { value }) => $.evolve({ value }),
  view: (h, model) => {
    const labels = h.props.labels.slice(0, MAX_TABS);
    const slots = h.slots as unknown as Record<string, never>;
    return Tabs(h, {
      props: {
        value: model.value,
        tabs: labels.map((_, index) => ({ value: String(index) })),
      },
      onEmit: {
        Selected: ({ value }) => DocsTabsMessage.SelectedTab({ value }),
      },
      view: (tabs) =>
        tabs
          .root(h.div.class("my-4 overflow-hidden rounded-lg border bg-card"))
          .children(
            tabs
              .list(
                h.div.class(
                  "flex gap-1 overflow-x-auto border-b bg-muted/40 px-2 pt-1.5",
                ),
              )
              .children(
                labels.map((label, index) =>
                  tabs
                    .tab({
                      element: h.button
                        .key(String(index))
                        .attr("type", "button")
                        .class(
                          "-mb-px cursor-pointer rounded-t-md border border-transparent px-3 py-1.5 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-active:border-border data-active:border-b-card data-active:bg-card data-active:font-medium data-active:text-foreground",
                        ),
                      value: String(index),
                    })
                    .children(label),
                ),
              ),
            labels.map((_, index) =>
              tabs
                .panel({
                  element: h.div.key(String(index)),
                  value: String(index),
                })
                ?.class("p-3 [&>:first-child]:mt-0 [&>:last-child]:mb-0")
                .children(slots[`panel${index}`]),
            ),
          ),
    });
  },
});
