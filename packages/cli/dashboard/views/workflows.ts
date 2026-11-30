import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardProvider } from "../dashboard-provider";

// Not ported yet.
export const WorkflowsView = Html.component({
  name: "WorkflowsView",
  props: Schema.Struct({ hidden: Schema.Boolean }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.div("Workflows"),
});
