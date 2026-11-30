/*
 * The APIs page. It stays mounted once opened (the shell passes `hidden` and
 * only hides it), so it keeps its place and what was typed into Try it while
 * other views are open. `path` is the operation the address last named.
 */
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { ApiReference } from "../components/api-reference";
import { DashboardProvider } from "../dashboard-provider";
import { Empty } from "../ui";

export const ApisView = Html.component({
  name: "ApisView",
  props: Schema.Struct({
    path: Schema.Array(Schema.String),
    hidden: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const api = h.reads.dashboard.api;
    return h.div
      .class("min-h-[calc(100svh-3.5rem)]", h.props.hidden ? "hidden" : "")
      .children(
        api && api.titles.length === 0
          ? Empty(
              h,
              "No API documents to show",
              "The app serves none: docs is false, and reference.documents is empty",
            )
          : api === null
            ? Empty(h, "Waiting for the app to start")
            : ApiReference(h, {
                key: "reference",
                props: {
                  revision: api.revision,
                  ...(api.appUrl === undefined ? {} : { appUrl: api.appUrl }),
                  path: h.props.path,
                  hidden: h.props.hidden,
                },
              }),
      );
  },
});
