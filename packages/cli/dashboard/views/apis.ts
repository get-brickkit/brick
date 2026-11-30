import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardProvider } from "../dashboard-provider";

// Not ported yet.
export const ApisView = Html.component({
  name: "ApisView",
  props: Schema.Struct({ path: Schema.Array(Schema.String), hidden: Schema.Boolean }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.div("APIs"),
});
