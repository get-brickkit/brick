/*
 * Everything about one request, beside the list: when it started, what ran,
 * how it ended, the lines it logged and its spans. `row` is what the list
 * already knows, shown while the spans load. A live request (`live`) is
 * already here; a stored one is fetched.
 */
import {
  Command,
  Component,
  Subscription,
  UiSchema,
  type View,
} from "@effect/ui";
import { Html, HtmlSubscription } from "@effect/ui/html";
import { Duration, Effect, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Check, Copy, X } from "lucide";
import { loadedExtension, mountExtension } from "../extension";
import {
  describeTrace,
  formatDateTime,
  formatDuration,
  formatTimestamp,
  isFailure,
} from "../format";
import { logsOfTrace } from "../logs";
import { HistoryTrace } from "../queries/HistoryTrace";
import { requestReport } from "../request-report";
import { HistoryTraceCodec, TraceSummaryCodec } from "../schema";
import {
  Badge,
  Button,
  TABS_TAB_BUTTON,
  ScrollArea,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  icon,
  type ButtonSize,
} from "../ui";
import { LogLevelLabel } from "./log-level";
import { routeLabel } from "./route-label";
import { Waterfall } from "./waterfall";

/** The built-in tab's value: an extension's tab ids are its own words, and this one cannot collide with a tab id that is a word. */
const DETAILS_TAB = "details tab";

export const RequestDrawerMessage = UiSchema.TaggedEnum({
  ClickedTab: { tabId: Schema.NullOr(Schema.String) },
  ClickedCopyReport: {},
  ClickedCopyTraceId: {},
  ExpiredCopiedNotice: {},
  ClickedClose: {},
  PressedEscape: {},
});
type Msg = typeof RequestDrawerMessage.Type;

export const RequestDrawerEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
});

/** Copy to the clipboard. A browser that refuses it just does not copy. */
const CopyText = Command.make(
  "CopyText",
  { args: { text: Schema.String } },
  ({ text }) =>
    Effect.promise(async () => {
      try {
        await navigator.clipboard?.writeText(text);
      } catch {
        // Not copied.
      }
    }).pipe(Effect.as(Component.noop)),
);

const RequestDrawerDef = Html.component({
  name: "RequestDrawer",
  props: Schema.Struct({
    traceId: Schema.String,
    /** What the list knows about it, until the spans arrive. */
    row: Schema.optionalKey(HistoryTraceCodec),
    /** The request, when it is one this run holds. */
    live: Schema.optionalKey(TraceSummaryCodec),
    /** Whether stored requests can be fetched. */
    lookBack: Schema.Boolean,
    now: Schema.Number,
    className: Schema.String,
    /** What an extension's drawer tab is told about the dashboard. */
    theme: Schema.Literals(["light", "dark"]),
    production: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** The extension tab showing; none is the request's own details. */
    tabId: Schema.NullOr(Schema.String),
    /** What was copied a moment ago. */
    copied: Schema.NullOr(Schema.Literals(["report", "traceId"])),
  }),
  message: RequestDrawerMessage,
  events: RequestDrawerEvents,
  queries: {
    stored: {
      query: HistoryTrace,
      // Never show another request's spans while this one loads.
      dropPrevious: true,
      args: ({ props }) =>
        props.lookBack && props.live === undefined
          ? { traceId: props.traceId }
          : undefined,
    },
  },
  restore: false,
});

const Fact = (
  h: Html.H<Msg>,
  options: {
    label: string;
    mono?: boolean;
    content: View.Children<Msg, never>;
  },
) =>
  h.div
    .class(
      "flex items-baseline justify-between gap-4 border-b px-3 py-2 text-sm last:border-b-0",
    )
    .children(
      h.span.class("shrink-0 text-muted-foreground").children(options.label),
      h.span
        .class(
          "min-w-0 text-right [overflow-wrap:anywhere]",
          options.mono && "font-mono text-xs",
        )
        .children(options.content),
    );

/** One moment in the request, joined to the next by a line. */
const Step = (
  h: Html.H<Msg>,
  options: {
    tone: "muted" | "ok" | "failed";
    title: string;
    aside?: string | undefined;
    content?: View.Children<Msg, never>;
  },
) =>
  h.div
    .class(
      "relative pb-3 pl-6 last:pb-0 before:absolute before:top-3 before:bottom-0 before:left-[5px] before:w-px before:bg-border last:before:hidden",
    )
    .children(
      h.i.class(
        "absolute top-1.5 left-0 size-[11px] rounded-full border-2 bg-background",
        options.tone === "ok" && "border-positive bg-positive",
        options.tone === "failed" && "border-destructive bg-destructive",
        options.tone === "muted" && "border-muted-foreground/60",
      ),
      h.div
        .class("flex items-baseline justify-between gap-3 text-sm")
        .children(
          h.span.class("font-medium").children(options.title),
          options.aside
            ? h.span
                .class("text-right text-xs text-muted-foreground tabular-nums")
                .children(options.aside)
            : null,
        ),
      options.content
        ? h.div.class("mt-2 border bg-card").children(options.content)
        : null,
    );

const CopyButton = (
  h: Html.H<Msg>,
  options: {
    copied: boolean;
    label: string;
    message: Msg;
    size?: Extract<ButtonSize, "icon" | "icon-xs">;
  },
) =>
  Button(h, { variant: "ghost", size: options.size ?? "icon" })
    .attr("aria-label", options.copied ? "Copied" : options.label)
    .attr("title", options.copied ? "Copied" : options.label)
    .on("click", options.message)
    .children(icon(h, options.copied ? Check : Copy));

export const RequestDrawerNoDeps = RequestDrawerDef.make({
  init: () => ({ tabId: null, copied: null }),
  update: ($, message) => {
    const stored = Option.getOrUndefined(AsyncResult.value($.queries.stored));
    const trace = $.props.live ?? stored;
    const source = trace ?? $.props.row;
    const missing =
      trace === undefined &&
      (AsyncResult.isFailure($.queries.stored) || !$.props.lookBack);
    return RequestDrawerMessage.match(message, {
      ClickedTab: ({ tabId }) => $.evolve({ tabId }),
      // The report is built here, when it is asked for: it holds every span.
      ClickedCopyReport: () =>
        source === undefined
          ? $.model
          : $.evolve({ copied: "report" }).run(
              CopyText.make({
                text: requestReport(source, trace, {
                  loading: trace === undefined && !missing,
                }),
              }),
            ),
      ClickedCopyTraceId: () =>
        $.evolve({ copied: "traceId" }).run(
          CopyText.make({ text: $.props.traceId }),
        ),
      ExpiredCopiedNotice: () => $.evolve({ copied: null }),
      ClickedClose: () => $.emit(RequestDrawerEvents.RequestedClose()),
      PressedEscape: () => $.emit(RequestDrawerEvents.RequestedClose()),
    });
  },
  subscriptions: ({ model }) => [
    // Escape in a field belongs to the field (it clears a search), not to the drawer.
    HtmlSubscription.onDocument("keydown", ({ key, editable }) =>
      key === "Escape" && !editable
        ? RequestDrawerMessage.PressedEscape()
        : undefined,
    ),
    model.copied !== null &&
      Subscription.make("copied-notice", model.copied, () =>
        Stream.fromEffect(
          Effect.sleep(Duration.millis(1200)).pipe(
            Effect.as(RequestDrawerMessage.ExpiredCopiedNotice()),
          ),
        ),
      ),
  ],
  view: (h, model) => {
    const { row, live, lookBack, now, className, traceId, theme, production } =
      h.props;
    const stored = Option.getOrUndefined(AsyncResult.value(h.queries.stored));
    const trace = live ?? stored;
    const source = trace ?? row;
    const missing =
      trace === undefined &&
      (AsyncResult.isFailure(h.queries.stored) || !lookBack);
    const failed = source ? isFailure(source) : false;
    const breakdown = trace ? describeTrace(trace) : undefined;
    const logs = trace ? logsOfTrace(trace) : undefined;
    const label = source ? routeLabel(source) : "Request";
    const duration = source?.durationMs;
    const tabs =
      loadedExtension().extension?.slots?.["request.drawer.tabs"] ?? [];
    const tab = tabs.find((item) => item.id === model.tabId);

    const details = source
      ? [
          h.div
            .key("started")
            .class("border-b p-3")
            .children(
              Step(h, {
                tone: "muted",
                title: "Request started",
                aside: `${formatDateTime(source.startMs, true)}.${String(
                  Math.floor(source.startMs % 1000),
                ).padStart(3, "0")}`,
              }),
            ),
          h.div
            .key("facts")
            .class("border-b")
            .children(
              Fact(h, {
                label: "Trace ID",
                mono: true,
                content: [
                  h.span.class("inline-flex items-center gap-1").children(
                    source.traceId,
                    CopyButton(h, {
                      copied: model.copied === "traceId",
                      label: "Copy trace ID",
                      message: RequestDrawerMessage.ClickedCopyTraceId(),
                      size: "icon-xs",
                    }),
                  ),
                ],
              }),
              source.route
                ? Fact(h, {
                    label: "Route",
                    mono: true,
                    content: [source.route],
                  })
                : null,
              source.path && source.path !== source.route
                ? Fact(h, { label: "Path", mono: true, content: [source.path] })
                : null,
              Fact(h, {
                label: "Status",
                content: [
                  h.span
                    .class(failed ? "text-destructive" : "text-positive")
                    .children(String(source.httpStatus ?? source.status)),
                ],
              }),
              Fact(h, {
                label: "Duration",
                content: [formatDuration(duration)],
              }),
              source.service
                ? Fact(h, {
                    label: "Handled by",
                    mono: true,
                    content: [
                      `${source.service}${source.action ? `.${source.action}` : ""}`,
                    ],
                  })
                : null,
            ),
          breakdown
            ? h.div
                .key("breakdown")
                .class("border-b p-3")
                .children(
                  breakdown.action
                    ? Step(h, {
                        tone: "muted",
                        title: "Action",
                        content: [
                          Fact(h, {
                            label: "Name",
                            mono: true,
                            content: [
                              breakdown.action.name.replace(/^action /, ""),
                            ],
                          }),
                          Fact(h, {
                            label: "Duration",
                            content: [
                              formatDuration(
                                breakdown.action.endMs === undefined
                                  ? undefined
                                  : breakdown.action.endMs -
                                      breakdown.action.startMs,
                              ),
                            ],
                          }),
                        ],
                      })
                    : null,
                  breakdown.calls.length > 0
                    ? Step(h, {
                        tone: "muted",
                        title: "Service calls",
                        aside: `${breakdown.calls.length}`,
                        content: breakdown.calls.map((call) =>
                          Fact(h, {
                            label: call.name.replace(/^rpc /, ""),
                            mono: true,
                            content: [
                              formatDuration(
                                call.endMs === undefined
                                  ? undefined
                                  : call.endMs - call.startMs,
                              ),
                            ],
                          }).key(call.spanId),
                        ),
                      })
                    : null,
                  breakdown.fetches.count > 0
                    ? Step(h, {
                        tone: "muted",
                        title: "Outbound HTTP",
                        content: [
                          Fact(h, {
                            label: "Calls",
                            content: [String(breakdown.fetches.count)],
                          }),
                          Fact(h, {
                            label: "Total time",
                            content: [
                              formatDuration(breakdown.fetches.totalMs),
                            ],
                          }),
                          Fact(h, {
                            label: "Slowest",
                            content: [
                              formatDuration(breakdown.fetches.slowestMs),
                            ],
                          }),
                        ],
                      })
                    : null,
                  breakdown.queries.count > 0
                    ? Step(h, {
                        tone: "muted",
                        title: "Database",
                        content: [
                          Fact(h, {
                            label: "Queries",
                            content: [String(breakdown.queries.count)],
                          }),
                          Fact(h, {
                            label: "Total time",
                            content: [
                              formatDuration(breakdown.queries.totalMs),
                            ],
                          }),
                          Fact(h, {
                            label: "Slowest",
                            content: [
                              formatDuration(breakdown.queries.slowestMs),
                            ],
                          }),
                        ],
                      })
                    : null,
                  Step(h, {
                    tone: failed ? "failed" : "ok",
                    title:
                      trace?.status === "running"
                        ? "Response in progress"
                        : `Response finished in ${formatDuration(duration)}`,
                    aside:
                      trace?.endMs === undefined
                        ? undefined
                        : formatTimestamp(trace.endMs, false),
                  }),
                )
            : null,
          breakdown?.exception || source.message
            ? h.div
                .key("error")
                .class("border-b p-3")
                .children(
                  h.div
                    .class("mb-2 text-sm font-medium text-destructive")
                    .children(breakdown?.exception?.code ?? "Error"),
                  h.p
                    .class("text-sm [overflow-wrap:anywhere]")
                    .children(
                      breakdown?.exception?.message ?? source.message ?? "",
                    ),
                  breakdown?.exception?.stack
                    ? h.details
                        .class("mt-2")
                        .children(
                          h.summary
                            .class(
                              "cursor-pointer text-xs text-muted-foreground",
                            )
                            .children("Stack trace"),
                          h.pre
                            .class(
                              "mt-2 max-h-60 overflow-auto border bg-muted/50 p-3 font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
                            )
                            .children(breakdown.exception.stack),
                        )
                    : null,
                )
            : null,
        ]
      : null;

    const logSection =
      logs && (logs.entries.length > 0 || logs.dropped > 0)
        ? h.div
            .key("logs")
            .class("border-b")
            .children(
              h.div
                .class("px-3 pt-3 text-sm font-medium")
                .children(
                  "Logs ",
                  h.span
                    .class("font-normal text-muted-foreground")
                    .children(String(logs.entries.length)),
                ),
              h.div.class("flex flex-col gap-1.5 p-3").children(
                logs.entries.map((entry) =>
                  h.div
                    .key(entry.id)
                    .class(
                      "grid grid-cols-[56px_36px_minmax(0,1fr)] items-baseline gap-2",
                    )
                    .attr("title", entry.span)
                    .children(
                      h.span
                        .class(
                          "font-mono text-xs text-muted-foreground tabular-nums",
                        )
                        .children(
                          `+${formatDuration(entry.timeMs - (trace?.startMs ?? 0))}`,
                        ),
                      LogLevelLabel(h, entry.level),
                      h.span
                        .class(
                          "font-mono text-xs leading-[18px] [overflow-wrap:anywhere] whitespace-pre-wrap",
                        )
                        .children(entry.message),
                    ),
                ),
                logs.dropped > 0
                  ? h.p
                      .class("text-xs text-muted-foreground")
                      .children(
                        `${logs.dropped} more ${logs.dropped === 1 ? "line was" : "lines were"} not kept: a span keeps its first 100.`,
                      )
                  : null,
              ),
            )
        : null;

    const waterfall = trace
      ? h.div
          .key("trace")
          .children(
            h.div.class("px-3 pt-3 text-sm font-medium").children("Trace"),
            Waterfall(h, { key: trace.traceId, props: { trace, now } }),
          )
      : h.div
          .key("waiting")
          .class(
            "grid place-items-center gap-1 px-4 py-10 text-center text-sm text-muted-foreground",
          )
          .children(
            missing
              ? [
                  h.div("This request is no longer kept"),
                  h.div
                    .class("text-xs")
                    .children(
                      "Live requests are held in memory; older ones come from history.",
                    ),
                ]
              : h.div("Loading request"),
          );

    const content = tab
      ? ([
          mountExtension(
            h,
            `drawer tab "${tab.id}"`,
            tab.component,
            `drawer-tab-${tab.id}`,
            {
              route: { view: "requests", path: [], traceId },
              theme,
              production,
              selectedRequestId: traceId,
              ...(trace ? { request: trace } : {}),
            },
          ),
        ] as const)
      : ([details, logSection, waterfall] as const);

    return h.aside
      .attr("aria-label", "Request details")
      .class("flex flex-col border bg-card", className)
      .children(
        h.header.class("flex items-center gap-1 border-b p-2 pl-3").children(
          source?.method
            ? Badge(h, "outline").class("font-mono").children(source.method)
            : null,
          h.span
            .class("min-w-0 flex-1 truncate pl-1 font-mono text-sm")
            .attr("title", label)
            .children(label),
          source
            ? CopyButton(h, {
                copied: model.copied === "report",
                label: "Copy everything about this request",
                message: RequestDrawerMessage.ClickedCopyReport(),
              })
            : null,
          Button(h, { variant: "ghost", size: "icon" })
            .attr("aria-label", "Close details")
            .on("click", RequestDrawerMessage.ClickedClose())
            .children(icon(h, X)),
        ),
        tabs.length > 0
          ? Tabs(h)
              .class("flex min-h-0 flex-1 flex-col")
              .prop("value", tab?.id ?? DETAILS_TAB)
              .on("valuechange", ({ value }) =>
                value === null
                  ? undefined
                  : RequestDrawerMessage.ClickedTab({
                      tabId: value === DETAILS_TAB ? null : value,
                    }),
              )
              .children(
                TabsList(h).children(
                  [{ id: DETAILS_TAB, label: "Details" }, ...tabs].map((item) =>
                    TabsTab(h)
                      .key(item.id)
                      .attr("value", item.id)
                      .children(
                        h.button
                          .attr("type", "button")
                          .class(TABS_TAB_BUTTON)
                          .children(item.label),
                      ),
                  ),
                ),
                TabsPanel(h)
                  .attr("value", tab?.id ?? DETAILS_TAB)
                  .class("flex min-h-0 flex-1 flex-col")
                  .children(
                    ScrollArea(h, { class: "min-h-0 flex-1" }).children(
                      h.div.class(tab ? "p-3" : "").children(...content),
                    ),
                  ),
              )
          : ScrollArea(h, { class: "min-h-0 flex-1" }).children(...content),
      );
  },
});

/** The drawer with the query it shows provided. */
export const RequestDrawer = RequestDrawerNoDeps.pipe(
  Component.provide(HistoryTrace.layer),
);
