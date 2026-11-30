/*
 * The Requests page: every request the app has served, with the one in the
 * route open beside the list. The log itself is `components/request-log.ts`;
 * this reads what it needs from the dashboard's live state.
 */
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { RequestLog } from "../components/request-log";
import { DashboardProvider } from "../dashboard-provider";
import { activityOf } from "../history";

export const RequestsView = Html.component({
  name: "RequestsView",
  props: Schema.Struct({
    /** The request in the address, `#/requests/<traceId>`. */
    traceId: Schema.optionalKey(Schema.String),
    /** The theme in effect, which an extension's drawer tab is told. */
    theme: Schema.Literals(["light", "dark"]),
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const state = h.reads.dashboard;
    const { traceId, theme } = h.props;
    return RequestLog(h, {
      key: "log",
      props: {
        ...(traceId === undefined ? {} : { traceId }),
        theme,
        production: state.mode === "production",
        historyDays: state.historyDays,
        activity: activityOf(state.traces),
      },
    });
  },
});
