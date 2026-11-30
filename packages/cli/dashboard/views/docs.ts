import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardProvider } from "../dashboard-provider";

// Not ported yet.
export const DocsView = Html.component({
  name: "DocsView",
  props: Schema.Struct({ path: Schema.Array(Schema.String), anchor: Schema.optionalKey(Schema.String) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.div("Docs"),
});
