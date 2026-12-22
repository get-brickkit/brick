/*
 * The app's developer documentation: its folder of pages in the dashboard,
 * with the page tree, search, and the dashboard's components plus the
 * project's own. A page's heading is the route's last segment after a `#`
 * (`#/docs/guide/setup%23install`; see `docs-link.ts`), so the address alone
 * says where to scroll.
 */
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DocsBrowser } from "../components/docs/DocsBrowser";
import { DashboardProvider } from "../dashboard-provider";
import { Empty } from "../ui";

export const DocsView = Html.component({
  name: "DocsView",
  props: Schema.Struct({ path: Schema.Array(Schema.String) }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
  restore: false,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const docs = h.reads.dashboard.docs;
    if (docs === null)
      return Empty(
        h,
        "No documentation",
        "Set documentation: './docs' in Brick.App() to show a folder of pages here",
      );
    if (docs.status === "missing")
      return Empty(
        h,
        "The docs need packages that are not installed",
        `Install them with: bun add -d ${docs.packages.join(" ")}`,
      );
    if (docs.status === "error")
      return Empty(h, "The docs cannot be shown", docs.message);
    return DocsBrowser(h, {
      key: "browser",
      props: {
        path: h.props.path,
        revision: docs.revision,
        title: docs.title,
        hasComponents: docs.components,
      },
    });
  },
});
