import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardProvider } from "../dashboard-provider";

// Not ported yet.
export const RequestsView = Html.component({
  name: "RequestsView",
  props: Schema.Struct({ traceId: Schema.optionalKey(Schema.String) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.div("Requests"),
});
