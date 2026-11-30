import {
  PageProps,
  Panel,
  PanelTitle,
  defineDashboard,
} from "@brickkit/cli/dashboard";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";

const Comments = Html.component({
  name: "Comments",
  props: PageProps,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    Panel(h).children(PanelTitle(h, "Comments"), h.div("From a plugin")),
});

export default defineDashboard({
  pages: [{ id: "comments", label: "Comments", component: Comments }],
});
