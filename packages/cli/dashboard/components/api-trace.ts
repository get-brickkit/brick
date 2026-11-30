/*
 * What the app recorded for the request Try it just sent: how it ended, the
 * stack when it failed, and its spans. The response names its trace in the
 * `x-trace-id` header; the trace itself arrives from the app a moment later,
 * through the live state.
 */
import { Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { DashboardProvider } from "../dashboard-provider";
import { describeTrace, formatDuration, spanDepths } from "../format";
import { AppRoute } from "../routes";

/** How long to wait for the app's trace before saying there is none. */
const WAIT = "4 seconds";

export const ApiTraceMessage = UiSchema.TaggedEnum({
  WaitedForTrace: {},
});

export const ApiTrace = Html.component({
  name: "ApiTrace",
  props: Schema.Struct({ traceId: Schema.String }),
  model: Schema.Struct({ gaveUp: Schema.Boolean }),
  message: ApiTraceMessage,
  reads: { dashboard: DashboardProvider },
  restore: false,
}).make({
  init: () => ({ gaveUp: false }),
  update: ($, message) =>
    ApiTraceMessage.match(message, {
      WaitedForTrace: () => $.evolve({ gaveUp: true }),
    }),
  subscriptions: ({ model }) => [
    !model.gaveUp &&
      Subscription.make(
        "wait-for-trace",
        Stream.fromEffect(
          Effect.sleep(WAIT).pipe(Effect.as(ApiTraceMessage.WaitedForTrace())),
        ),
      ),
  ],
  view: (h, model) => {
    const { traceId } = h.props;
    const { traces, failures } = h.reads.dashboard;
    const trace = traces.find((item) => item.traceId === traceId);
    const failure = failures.find((item) => item.traceId === traceId);
    const exception = trace ? describeTrace(trace).exception : undefined;
    const code = failure?.code ?? exception?.code;
    const message = failure?.message ?? exception?.message ?? trace?.message;
    const stack = failure?.stack ?? exception?.stack;
    const depths = trace ? spanDepths(trace.spans) : undefined;

    return h.div.class("border-t text-sm").children(
      h.div.class("flex items-center gap-2 px-4 py-2.5").children(
        h.span.class("text-[0.8125rem] font-medium").children("Trace"),
        h.span
          .class(
            "min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground",
          )
          .attr("title", traceId)
          .children(traceId),
        // A new tab: Try it stays as it is, with what was typed into it.
        h.a
          .attr("href", AppRoute.Request.href({ params: { traceId } }))
          .attr("target", "_blank")
          .attr("rel", "noreferrer")
          .class(
            "shrink-0 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground",
          )
          .children("Open request"),
      ),
      !trace && !failure
        ? h.p
            .class("px-4 pb-3 text-xs text-muted-foreground")
            .children(
              model.gaveUp
                ? "The app recorded no trace for this request."
                : "Waiting for the app's trace…",
            )
        : h.div.class("flex flex-col gap-3 px-4 pb-4").children(
            trace
              ? h.p
                  .class("text-xs text-muted-foreground")
                  .children(
                    [
                      trace.service && trace.action
                        ? `${trace.service}.${trace.action}`
                        : trace.route,
                      trace.status === "running"
                        ? "running"
                        : formatDuration(trace.durationMs),
                      `${trace.spans.length} spans`,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  )
              : null,
            code || message || stack
              ? h.div
                  .class("flex flex-col gap-1.5")
                  .children(
                    code
                      ? h.span
                          .class("font-medium text-destructive")
                          .children(code)
                      : null,
                    message
                      ? h.p.class("[overflow-wrap:anywhere]").children(message)
                      : null,
                    stack
                      ? h.pre
                          .class(
                            "max-h-64 overflow-auto rounded-lg border bg-secondary/50 p-3 font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
                          )
                          .children(stack)
                      : null,
                  )
              : null,
            trace && depths && trace.spans.length > 0
              ? h.details.children(
                  h.summary
                    .class("cursor-pointer text-xs text-muted-foreground")
                    .children("Spans"),
                  h.ul
                    .class("mt-2 flex flex-col gap-1 font-mono text-xs")
                    .children(
                      trace.spans.map((span) =>
                        h.li
                          .key(span.spanId)
                          .class("flex items-baseline gap-2")
                          .style({
                            paddingLeft: `${(depths.get(span.spanId) ?? 0) * 12}px`,
                          })
                          .children(
                            h.span
                              .class(
                                "min-w-0 flex-1 truncate",
                                span.status === "error"
                                  ? "text-destructive"
                                  : "",
                              )
                              .attr("title", span.name)
                              .children(span.name),
                            h.span
                              .class("shrink-0 text-muted-foreground")
                              .children(
                                span.endMs === undefined
                                  ? "running"
                                  : formatDuration(span.endMs - span.startMs),
                              ),
                          ),
                      ),
                    ),
                )
              : null,
          ),
    );
  },
});
