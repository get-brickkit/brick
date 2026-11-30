/*
 * Tabs in a docs page (`<Tabs items>`, and the code tabs the `npm` fence and
 * `tab="..."` fences make). The page's `Tab` panels are slots: the page draws
 * them with its own `h`, and this component decides which one shows.
 */
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../../sdk";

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
  // The active tab's position, as text (tabs are named by strings).
  model: Schema.Struct({ value: Schema.String }),
  message: DocsTabsMessage,
  slots: SLOT_NAMES,
  restore: false,
}).make({
  init: ($) => ({
    value: String(
      Math.max(
        Math.min(
          Math.floor($.props.initial),
          Math.min($.props.labels.length, MAX_TABS) - 1,
        ),
        0,
      ),
    ),
  }),
  update: ($, { value }) => $.evolve({ value }),
  view: (h, model) => {
    const labels = h.props.labels.slice(0, MAX_TABS);
    const slots = h.slots as unknown as Record<string, never>;
    return Tabs(h)
      .class("my-4 block overflow-hidden rounded-lg border bg-card")
      .prop("value", model.value)
      .on("valuechange", ({ value }) =>
        value === null ? undefined : DocsTabsMessage.SelectedTab({ value }),
      )
      .children(
        TabsList(h)
          .class("overflow-x-auto bg-muted/40 pt-1.5")
          .children(
            labels.map((label, index) =>
              TabsTab(h)
                .key(String(index))
                .attr("value", String(index))
                .children(
                  h.button
                    .attr("type", "button")
                    .class(
                      "-mb-px cursor-pointer rounded-t-md border border-transparent px-3 py-1.5 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 aria-selected:border-border aria-selected:border-b-card aria-selected:bg-card aria-selected:font-medium aria-selected:text-foreground",
                    )
                    .children(label),
                ),
            ),
          ),
        labels.map((_, index) =>
          TabsPanel(h)
            .key(String(index))
            .attr("value", String(index))
            .class("p-3 [&>:first-child]:mt-0 [&>:last-child]:mb-0")
            // Only the active tab's page content is drawn.
            .children(
              model.value === String(index) ? slots[`panel${index}`] : null,
            ),
        ),
      );
  },
});
