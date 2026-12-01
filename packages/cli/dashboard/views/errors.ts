/*
 * Failed requests, startup failures and crashes, newest first.
 */
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { DashboardProvider } from "../dashboard-provider";
import { formatClock } from "../format";
import { AppRoute } from "../routes";
import { Badge, buttonClass, Empty, PageHeader, Panel } from "../ui";

export const ErrorsView = Html.component({
  name: "ErrorsView",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { dashboard: DashboardProvider },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { failures, traces, historyDays, peers } = h.reads.dashboard;
    const tagged = (peers?.length ?? 0) > 0;
    // Whether requests that have left memory can still be opened from history.
    const canLookBack = historyDays > 0;
    return h.div.class("flex flex-col gap-4").children(
      PageHeader(h, {
        title: "Errors",
        description:
          "Failed requests, startup failures, and crashes, newest first",
      }),
      failures.length === 0
        ? Panel(h).children(Empty(h, "No errors recorded"))
        : h.div.class("flex flex-col gap-4").children(
            failures.map((failure) => {
              const traceId = failure.traceId;
              const known =
                traceId !== undefined &&
                (canLookBack ||
                  traces.some((trace) => trace.traceId === traceId));
              const where = [
                failure.route,
                failure.service && failure.action
                  ? `${failure.service}.${failure.action}`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ");
              return Panel(h)
                .key(`${failure.instance ?? ""}:${failure.id}`)
                .children(
                  h.div.class("flex flex-col gap-2 p-4").children(
                    h.div
                      .class("flex flex-wrap items-center gap-2")
                      .children(
                        h.span
                          .class("font-semibold text-destructive")
                          .children(failure.code),
                        failure.status !== undefined
                          ? Badge(h, "destructive").children(
                              `HTTP ${failure.status}`,
                            )
                          : null,
                        Badge(h, "outline").children(failure.phase),
                        tagged && failure.instance
                          ? Badge(h, "outline").children(failure.instance)
                          : null,
                        h.span
                          .class("text-xs text-muted-foreground tabular-nums")
                          .children(formatClock(failure.at)),
                      ),
                    h.div
                      .class("[overflow-wrap:anywhere]")
                      .children(failure.message),
                    where
                      ? h.div
                          .class("font-mono text-xs text-muted-foreground")
                          .children(where)
                      : null,
                    known && traceId
                      ? h.a
                          .attr(
                            "href",
                            AppRoute.Request.href({ params: { traceId } }),
                          )
                          .class(buttonClass("outline", "sm"), "self-start")
                          .children("Open request")
                      : null,
                    failure.stack
                      ? h.details.children(
                          h.summary
                            .class(
                              "cursor-pointer text-xs text-muted-foreground",
                            )
                            .children("Stack trace"),
                          h.pre
                            .class(
                              "mt-2 overflow-auto border bg-muted/50 p-3 font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
                            )
                            .children(failure.stack),
                        )
                      : null,
                  ),
                );
            }),
          ),
    );
  },
});
