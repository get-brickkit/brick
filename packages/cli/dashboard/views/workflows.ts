import { Component, Mount } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { ROUTES, SHELL } from "../../src/dashboard-protocol";
import { DashboardProvider } from "../dashboard-provider";
import { runsElsewhere } from "../state";
import { Empty } from "../ui";

/**
 * The project's theme applies to the inspector too: it uses the same tokens.
 * Run when the frame loads, with the frame's node.
 */
const ThemeInspector = Mount.make(
  "ThemeInspector",
  {},
  (frame: HTMLIFrameElement) =>
    Effect.sync(() => {
      const apply = () => {
        const theme = document.querySelector(SHELL.themeLink);
        const head = frame.contentDocument?.head;
        if (theme && head) head.append(theme.cloneNode());
      };
      frame.addEventListener("load", apply);
      if (frame.contentDocument?.readyState === "complete") apply();
      return Component.noop;
    }),
);

/**
 * The Workflow SDK's own inspector, served by the dashboard at `/workflows`
 * and shown whole in a frame. Like the API reference it stays mounted once
 * opened (`hidden` only hides it), so a run you were reading is still open when
 * you come back, and after the app restarts.
 */
export const WorkflowsView = Html.component({
  name: "WorkflowsView",
  props: Schema.Struct({ hidden: Schema.Boolean }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
  restore: false,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { inspector, inspectorSeen } = h.reads.dashboard;
    const elsewhere = runsElsewhere(h.reads.dashboard);
    const { hidden } = h.props;
    // The inspector stops while the app restarts; the frame keeps its page meanwhile.
    if (!inspectorSeen)
      return hidden
        ? h.div.class("hidden")
        : Empty(
            h,
            "The workflow inspector is not running",
            "It needs a workflow listener in the app, and shows its runs once the app is up.",
          );
    return h.div
      .class(
        "relative h-[calc(100svh-3.5rem)] flex-col",
        hidden ? "hidden" : "flex",
      )
      .children(
        inspector
          ? null
          : h.div
              .class(
                "absolute inset-x-0 top-0 border-b bg-background px-4 py-2 text-center text-xs text-muted-foreground",
              )
              .children(
                "The workflow inspector is not running. The app may be restarting.",
              ),
        // In the flow, not over the frame: it stays while the inspector runs.
        elsewhere === null
          ? null
          : h.div
              .class(
                "border-b px-4 py-2 text-center text-xs text-muted-foreground",
              )
              .children(elsewhere),
        h.iframe
          .attr("title", "Workflow inspector")
          .attr("src", `${ROUTES.workflows.path}/`)
          .class("min-h-0 w-full flex-1 border-0")
          .onMount(ThemeInspector({})),
      );
  },
});
