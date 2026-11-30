import {
  DashboardProvider,
  PageProps,
  Panel,
  PanelTitle,
  defineDashboard,
} from "@brickkit/cli/dashboard";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";

// A page is an Effect UI component. It reads the dashboard's live state from
// the provider the dashboard wraps every page in.
const Queues = Html.component({
  name: "Queues",
  props: PageProps,
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    Panel(h).children(
      PanelTitle(h, "Queue depth"),
      h.div
        .class("bg-chart-3 p-7")
        .children(String(h.reads.dashboard.traces.length)),
    ),
});

export default defineDashboard({
  pages: [
    {
      id: "queues",
      label: "Queues",
      after: "overview",
      production: true,
      component: Queues,
    },
  ],
});
