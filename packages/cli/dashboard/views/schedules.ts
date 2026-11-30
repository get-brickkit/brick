import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardProvider } from "../dashboard-provider";

// Not ported yet.
export const SchedulesView = Html.component({
  name: "SchedulesView",
  props: Schema.Struct({  }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.div("Schedules"),
});
