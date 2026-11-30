/*
 * The component the page mounts: the live-state owner around the shell, inside
 * the extensions' roots (outermost first), if any.
 */
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardProvider } from "./dashboard-provider";
import { loadedExtension, mountExtension } from "./extension";
import { AppRoute } from "./routes";
import { Shell } from "./app";

export const Root = Html.component({
  name: "Root",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({}),
  message: Schema.Never,
  restore: false,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const content = () =>
      DashboardProvider(h, {
        key: "dashboard",
        props: {},
        view: () => Shell(h, { key: "shell", props: { route: h.props.route } }),
      });
    // An extension's root wraps the dashboard; a root that fails leaves the
    // dashboard running without it (`fallback` shows the error, and the
    // content stays reachable below it).
    const roots = loadedExtension().roots ?? [];
    return roots.reduceRight<() => unknown>(
      (inner, root, index) => () =>
        mountExtension(
          h,
          "root",
          root,
          `root-${index}`,
          {},
          {
            children: inner(),
          },
        ),
      content,
    )() as ReturnType<typeof content>;
  },
});
