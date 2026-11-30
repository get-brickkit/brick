/*
 * Each time the app started, restarted, or exited.
 */
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardProvider } from "../dashboard-provider";
import { formatClock } from "../format";
import { Badge, Empty, PageHeader, Panel } from "../ui";

export const ReloadsView = Html.component({
  name: "ReloadsView",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { reloads } = h.reads.dashboard;
    return h.div.class("flex flex-col gap-4").children(
      PageHeader(h, {
        title: "Reloads",
        description: "Each time the app started, restarted, or exited",
      }),
      Panel(h).children(
        reloads.length === 0
          ? Empty(h, "No reloads yet")
          : reloads.map((reload) =>
              h.div
                .key(String(reload.id))
                .class(
                  "grid min-h-10 grid-cols-[72px_96px_minmax(0,1fr)_auto] items-center gap-3 border-b px-4 py-2 text-sm last:border-b-0",
                )
                .children(
                  h.span
                    .class("text-muted-foreground tabular-nums")
                    .children(formatClock(reload.at)),
                  h.span.class("font-medium").children(reload.kind),
                  h.span
                    .class("truncate text-muted-foreground")
                    .children(reload.detail ?? ""),
                  Badge(h, "outline").children(
                    `Generation ${reload.generation}`,
                  ),
                ),
            ),
      ),
    );
  },
});
