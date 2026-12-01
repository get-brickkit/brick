/*
 * Every request the app has served, live or from history, in one list with
 * filters on the left, a timeline on top, and the selected request beside it.
 *
 * Live is this run's requests, filtered here from the dashboard's live state.
 * A stored range (or a chosen window) is asked of history: one query each for
 * the rows (a page at a time), the counts, the volume and the totals. The
 * stored list follows the app: a moment after the app finishes something new,
 * it asks again (`CaughtUp`).
 */
import { Command, Component, Router, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlFiles } from "@effect/ui/html";
import {
  Activity,
  Download,
  Gauge,
  ListFilter,
  RefreshCw,
  Timer,
  TriangleAlert,
} from "lucide";
import { Clock, Duration, Effect, Layer, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { REQUEST_FILTER_ID } from "../app";
import { DashboardProvider } from "../dashboard-provider";
import {
  hasFilters,
  historyParams,
  sparkGroups,
  type LogFilters,
  type LogRow,
} from "../filters";
import {
  formatCount,
  formatDuration,
  formatPercent,
  formatTimestamp,
} from "../format";
import {
  CATCH_UP_MS,
  RANGE_CHOICES,
  RANGE_STORAGE_KEY,
  RANGES,
  RangeChoiceSchema,
  LogFiltersSchema,
  WindowSchema,
  historyArgs,
  rangeMs,
  rangesWithin,
  storeChoice,
  storedChoice,
  windowOf,
  type HistoryArgs,
  type RangeChoice,
  type Window,
} from "../history";
import { HistoryFacets } from "../queries/HistoryFacets";
import { HistorySummary } from "../queries/HistorySummary";
import { HistoryTraces } from "../queries/HistoryTraces";
import { HistoryVolume } from "../queries/HistoryVolume";
import { AppRoute } from "../routes";
import { Button, Empty, Input, Metric, Panel, buttonClass, icon } from "../ui";
import {
  applyFilters,
  bucketRows,
  computeFacets,
  outcomeOf,
  summarizeRows,
  toRow,
  tracesToCsv,
} from "../../src/dashboard-query";
import type { TraceSummary } from "../../src/dashboard-protocol";
import { exportUrl } from "../peers";
import { FacetPanel } from "./facet-panel";
import { RequestDrawer } from "./request-drawer";
import { routeLabel } from "./route-label";
import { Segmented } from "./segmented";
import { TimelineStrip } from "./timeline-strip";
import { TimeRangePicker } from "./time-range-picker";

const LIVE_WINDOW_MS = 15 * 60_000;
const LIVE_BUCKETS = 60;

const SORTS = [
  { value: "recent", label: "Newest" },
  { value: "slowest", label: "Slowest" },
] as const;

const OUTCOME_TEXT = {
  ok: "text-positive",
  client: "text-destructive",
  server: "text-destructive",
} as const;

export const RequestLogMessage = UiSchema.TaggedEnum({
  ClickedFiltersButton: {},
  UpdatedSearch: { text: Schema.String },
  PickedRange: { choice: RangeChoiceSchema },
  PickedSort: { sort: Schema.Literals(["recent", "slowest"]) },
  BrushedTimeline: { from: Schema.Number, to: Schema.Number },
  AppliedCustomRange: { from: Schema.Number, to: Schema.Number },
  ClearedCustomRange: {},
  RequestedFacetFilters: { filters: LogFiltersSchema },
  ClickedClearFilters: {},
  ClickedRefresh: {},
  ClickedShowMore: {},
  ClickedExport: {},
  RequestedCloseDrawer: {},
  ClickedBackdrop: {},
  Ticked: { now: Schema.Number },
  // The app finished something, and the stored list asks again.
  CaughtUp: { activity: Schema.String, now: Schema.Number },
});

const Navigation = Router.navigable(AppRoute);

export const PersistRange = Command.make(
  "PersistRange",
  { args: { choice: RangeChoiceSchema } },
  ({ choice }) =>
    Effect.sync(() => storeChoice(RANGE_STORAGE_KEY, choice)).pipe(
      Effect.as(Component.noop),
    ),
);

/** Hand the browser this run's requests as a CSV file. */
const DownloadCsv = Command.make(
  "DownloadCsv",
  { args: { text: Schema.String } },
  ({ text }) =>
    HtmlFiles.download(
      new File([text], "brick-requests.csv", { type: "text/csv" }),
    ).pipe(Effect.as(Component.noop)),
);

const RequestLogDef = Html.component({
  name: "RequestLog",
  props: Schema.Struct({
    /** The request open in the drawer. */
    traceId: Schema.optionalKey(Schema.String),
    /** What an extension's drawer tab is told about the dashboard. */
    theme: Schema.Literals(["light", "dark"]),
    production: Schema.Boolean,
    /** Days of requests kept on disk; zero when history is off. */
    historyDays: Schema.Number,
    /** Changes when the app finishes a request, so history can catch up. */
    activity: Schema.String,
  }),
  model: Schema.Struct({
    choice: RangeChoiceSchema,
    /** A window chosen by time, which wins over `choice`. */
    custom: Schema.NullOr(WindowSchema),
    filters: LogFiltersSchema,
    /** What the search box holds; the stored queries wait for it to settle. */
    typed: Schema.String,
    showFilters: Schema.Boolean,
    /** The present, moved on each second, so running requests keep growing. */
    now: Schema.Number,
    /** Where a moving stored window ends: the last time the list moved to the present. */
    anchor: Schema.Number,
    /** Asks history again for the same window. */
    rev: Schema.Number,
    /** The `activity` the stored list has caught up to. */
    caughtUp: Schema.String,
  }),
  message: RequestLogMessage,
  reads: { dashboard: DashboardProvider },
  queries: {
    rows: { query: HistoryTraces, debounce: "250 millis", args: storedArgs },
    facets: { query: HistoryFacets, debounce: "250 millis", args: storedArgs },
    volume: { query: HistoryVolume, debounce: "250 millis", args: storedArgs },
    summary: {
      query: HistorySummary,
      debounce: "250 millis",
      args: storedArgs,
    },
  },
  restore: false,
});

interface Shape {
  readonly choice: RangeChoice;
  readonly custom: Window | null;
  readonly filters: LogFilters;
  readonly typed: string;
  readonly anchor: number;
  readonly rev: number;
}

/** A chosen time is looked up in history, whatever range is picked beside it. */
const isLive = (shape: Pick<Shape, "choice" | "custom">, historyDays: number) =>
  (shape.choice === "live" && shape.custom === null) || historyDays <= 0;

const appliedOf = (shape: Pick<Shape, "filters" | "typed">): LogFilters => ({
  ...shape.filters,
  query: shape.typed,
});

/** The stored window: the chosen one, or the range back from the anchor. */
const windowFor = (
  shape: Pick<Shape, "choice" | "custom" | "anchor">,
): Window =>
  windowOf(
    shape.choice === "live" ? rangeMs("7d") : rangeMs(shape.choice),
    shape.custom,
    shape.anchor,
  );

function storedArgs({
  model,
  props,
}: {
  readonly model: Shape;
  readonly props: { readonly historyDays: number };
}): HistoryArgs | undefined {
  return isLive(model, props.historyDays)
    ? undefined
    : historyArgs(windowFor(model), appliedOf(model), model.rev);
}

/** The log's columns; the time is wider when it carries a date. */
const columns = (withDate: boolean) =>
  withDate
    ? "grid-cols-[150px_minmax(0,84px)_minmax(0,1.2fr)_64px_minmax(0,1fr)] max-md:grid-cols-[130px_minmax(0,76px)_minmax(0,1fr)_60px]"
    : "grid-cols-[104px_minmax(0,84px)_minmax(0,1.2fr)_64px_minmax(0,1fr)] max-md:grid-cols-[96px_minmax(0,76px)_minmax(0,1fr)_60px]";

const NO_FILTERS_OF = (sort: LogFilters["sort"]) => ({
  query: "",
  outcomes: [],
  methods: [],
  services: [],
  endpoints: [],
  instances: [],
  sort,
});

const requestRow = RequestLogDef.fragment(
  (
    h,
    options: {
      row: LogRow;
      withDate: boolean;
      selected: boolean;
      /** Show which instance served it: the page merges several. */
      tagged: boolean;
    },
  ) => {
    const { row, withDate, selected, tagged } = options;
    const outcome = outcomeOf(row);
    return h.a
      .key(row.traceId)
      .attr("role", "listitem")
      .attr("href", AppRoute.Request.href({ params: { traceId: row.traceId } }))
      .attr("data-selected", String(selected))
      .class(
        "grid min-h-9 items-center gap-3 border-b px-4 text-sm last:border-b-0 hover:bg-muted/50 data-[selected=true]:bg-muted",
        columns(withDate),
      )
      .children(
        h.span
          .class(
            "truncate font-mono text-xs text-muted-foreground tabular-nums",
          )
          .children(formatTimestamp(row.startMs, withDate)),
        h.span
          .class("flex items-baseline gap-1.5 font-mono text-xs")
          .children(
            h.span.class("text-muted-foreground").children(row.method ?? ""),
            row.status === "running"
              ? h.i.class(
                  "inline-block size-1.5 animate-pulse self-center rounded-full bg-foreground",
                )
              : h.span
                  .class(OUTCOME_TEXT[outcome])
                  .children(String(row.httpStatus ?? row.status)),
          ),
        h.span
          .class("truncate")
          .attr("title", routeLabel(row))
          .children(
            tagged && row.instance
              ? h.span
                  .class("mr-2 text-xs text-muted-foreground")
                  .children(row.instance)
              : null,
            routeLabel(row),
          ),
        h.span
          .class("text-right text-xs text-muted-foreground tabular-nums")
          .children(formatDuration(row.durationMs)),
        h.span
          .class(
            "truncate text-xs max-md:hidden",
            row.message ? "text-destructive" : "text-muted-foreground",
          )
          .attr("title", row.message ?? "")
          .children(
            row.message ??
              (row.service
                ? `${row.service}${row.action ? `.${row.action}` : ""}`
                : ""),
          ),
      );
  },
);

export const RequestLogNoDeps = RequestLogDef.make({
  init: ($) => {
    const now = Date.now();
    return {
      // Only a range the toolbar offers: a longer saved one would be in force but not shown.
      choice: storedChoice<RangeChoice>(
        RANGE_STORAGE_KEY,
        ["live", ...rangesWithin($.props.historyDays).map((r) => r.value)],
        "live",
      ),
      custom: null,
      filters: NO_FILTERS_OF("recent"),
      typed: "",
      showFilters: false,
      now,
      anchor: now,
      rev: 0,
      caughtUp: $.props.activity,
    };
  },
  update: ($, message) => {
    const ask = (now: number) => ({ anchor: now, rev: $.model.rev + 1 });
    return RequestLogMessage.match(message, {
      ClickedFiltersButton: () =>
        $.evolve({ showFilters: !$.model.showFilters }),
      UpdatedSearch: ({ text }) => $.evolve({ typed: text }),
      PickedRange: ({ choice }) =>
        $.evolve({ choice, custom: null, anchor: $.model.now }).run(
          PersistRange.make({ choice }),
        ),
      PickedSort: ({ sort }) =>
        $.evolve({ filters: { ...$.model.filters, sort } }),
      BrushedTimeline: ({ from, to }) => $.evolve({ custom: { from, to } }),
      AppliedCustomRange: ({ from, to }) => $.evolve({ custom: { from, to } }),
      ClearedCustomRange: () => $.evolve({ custom: null, anchor: $.model.now }),
      // The panel gets the search text with the facets, and Clear all sends it back empty.
      RequestedFacetFilters: ({ filters }) =>
        $.evolve({ filters, typed: filters.query }),
      ClickedClearFilters: () =>
        $.evolve({ filters: NO_FILTERS_OF($.model.filters.sort), typed: "" }),
      ClickedRefresh: () => $.evolve(ask($.model.now)),
      ClickedShowMore: () => $.loadMore("rows"),
      ClickedExport: () => {
        const { traces } = $.reads.dashboard;
        const rows = applyFilters(traces.map(toRow), appliedOf($.model));
        return $.run(DownloadCsv.make({ text: tracesToCsv(rows) }));
      },
      RequestedCloseDrawer: () =>
        $.run(Navigation.Requests.push().pipe(Command.asNoop)),
      ClickedBackdrop: () =>
        $.run(Navigation.Requests.push().pipe(Command.asNoop)),
      Ticked: ({ now }) => $.evolve({ now }),
      CaughtUp: ({ activity, now }) =>
        $.evolve({ ...ask(now), caughtUp: activity }),
    });
  },
  subscriptions: ({ model, props }) => [
    Subscription.make(
      "now",
      Stream.tick(Duration.seconds(1)).pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map((now) => RequestLogMessage.Ticked({ now })),
      ),
    ),
    // A moment after the app finishes a request, the stored list asks again.
    !isLive(model, props.historyDays) &&
      props.activity !== model.caughtUp &&
      Subscription.make("catch-up", props.activity, (activity) =>
        Stream.fromEffect(
          Effect.sleep(Duration.millis(CATCH_UP_MS)).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map((now) => RequestLogMessage.CaughtUp({ activity, now })),
          ),
        ),
      ),
  ],
  view: (h, model) => {
    const { traceId, historyDays, theme, production } = h.props;
    const state = h.reads.dashboard;
    const traces: ReadonlyArray<TraceSummary> = state.traces;
    const lookBack = historyDays > 0;
    const live = isLive(model, historyDays);
    const applied = appliedOf(model);
    const { now } = model;

    // Live: this run's requests, filtered here.
    const liveRows = traces.map(toRow);
    const liveShown = applyFilters(liveRows, applied);
    const liveFacets = computeFacets(liveRows, applied);
    // The strip covers the last few minutes, or further back to reach the
    // oldest request still listed.
    const liveStart = Math.min(
      now - LIVE_WINDOW_MS,
      ...liveShown.map((row) => row.startMs),
    );

    // History: the same, filtered by the database.
    const rowsResult = h.queries.rows;
    const pages = Option.getOrUndefined(AsyncResult.value(rowsResult));
    const storedRows: ReadonlyArray<LogRow> = pages?.items ?? [];
    const storedWindow = windowFor(model);
    const rows: ReadonlyArray<LogRow> = live ? liveShown : storedRows;
    const total = live ? liveShown.length : (pages?.pages[0]?.total ?? 0);
    const facets = live
      ? liveFacets
      : Option.getOrUndefined(AsyncResult.value(h.queries.facets));
    const volume = live
      ? bucketRows(liveShown, liveStart, now, LIVE_BUCKETS)
      : Option.getOrUndefined(AsyncResult.value(h.queries.volume));
    const frame = live ? { from: liveStart, to: now } : storedWindow;
    const summary = live
      ? summarizeRows(liveShown)
      : Option.getOrUndefined(AsyncResult.value(h.queries.summary));
    const sparks = sparkGroups(volume ? [...volume] : undefined);
    const loading =
      !live && storedRows.length === 0 && AsyncResult.isWaiting(rowsResult);
    const failed = !live && AsyncResult.isFailure(rowsResult);
    // Times carry a date once the list reaches back past today.
    const longWindow = frame.to - frame.from > 12 * 3_600_000;
    const filtered = hasFilters(applied);
    const range = RANGES.find((item) => item.value === model.choice);
    const scope = live
      ? "in this run"
      : model.custom
        ? "in the chosen time"
        : `in the last ${range?.text ?? "week"}`;
    const noRequests = !summary || summary.total === 0;
    const tagged = (state.peers?.length ?? 0) > 0;
    // Peers whose rows are missing: the live stream dropped, or history did not answer.
    const down = live
      ? Object.entries(state.peersUp)
          .filter(([, up]) => !up)
          .map(([name]) => name)
      : [...new Set(pages?.pages.flatMap((page) => page.down ?? []))];
    // Each instance's history holds only its own rows: export needs one chosen.
    const exportable = !tagged || applied.instances.length === 1;
    const failures = summary ? summary.clientErrors + summary.serverErrors : 0;

    const liveTrace =
      traceId === undefined
        ? undefined
        : traces.find((trace) => trace.traceId === traceId);
    const selectedRow =
      traceId === undefined
        ? undefined
        : (rows.find((row) => row.traceId === traceId) ??
          (liveTrace ? toRow(liveTrace) : undefined));

    const emptyTitle = loading
      ? "Loading requests"
      : filtered
        ? "No requests match these filters"
        : live
          ? "No requests yet"
          : "No requests in this range";

    const toolbar = h.div.class("flex flex-wrap items-center gap-2").children(
      Button(h, { variant: "outline" })
        .class("lg:hidden")
        .attr("aria-expanded", model.showFilters ? "true" : "false")
        .on("click", RequestLogMessage.ClickedFiltersButton())
        .children(icon(h, ListFilter), "Filters"),
      Input(h)
        .attrs({
          id: REQUEST_FILTER_ID,
          type: "search",
          placeholder: "Search by route, path, action, or message",
          "aria-label": "Search requests",
        })
        .class("min-w-40 flex-1")
        .value(model.typed)
        .on("input", ({ value }) =>
          RequestLogMessage.UpdatedSearch({ text: value }),
        ),
      lookBack
        ? Segmented(h, {
            key: "range",
            label: "Time range",
            value: model.custom ? undefined : model.choice,
            items: [
              {
                value: "live",
                label: "Live",
                dot: model.choice === "live" && !model.custom ? "live" : "idle",
              },
              ...rangesWithin(historyDays).map((item) => ({
                value: item.value,
                label: item.label,
              })),
            ],
            onPick: (value) => {
              const choice = RANGE_CHOICES.find((item) => item === value);
              return RequestLogMessage.PickedRange({
                choice: choice ?? "live",
              });
            },
          })
        : null,
      lookBack
        ? TimeRangePicker(h, {
            key: "picker",
            props: {
              ...(model.custom ? { value: model.custom } : {}),
              historyDays,
            },
            onEmit: {
              Applied: ({ from, to }) =>
                RequestLogMessage.AppliedCustomRange({ from, to }),
              Cleared: () => RequestLogMessage.ClearedCustomRange(),
            },
          })
        : null,
      live
        ? null
        : Button(h, { variant: "outline", size: "icon" })
            .attr("aria-label", "Refresh requests")
            .on("click", RequestLogMessage.ClickedRefresh())
            .children(icon(h, RefreshCw)),
      live
        ? Button(h, { variant: "outline" })
            .disabled(liveShown.length === 0)
            .on("click", RequestLogMessage.ClickedExport())
            .children(icon(h, Download), "Export")
        : exportable
          ? h.a
              .attr("download", "")
              .attr(
                "href",
                exportUrl(historyParams(frame, applied), state.peers ?? []),
              )
              .class(buttonClass("outline"))
              .children(icon(h, Download), "Export")
          : Button(h, { variant: "outline" })
              .disabled(true)
              .attr("title", "Choose one instance in Filters to export")
              .children(icon(h, Download), "Export"),
    );

    const list = h.div.class("flex min-w-0 flex-col").children(
      h.div
        .class("flex items-center justify-between gap-2 border-b px-4 py-2")
        .children(
          h.span
            .class("text-xs text-muted-foreground tabular-nums")
            .children(
              failed
                ? "Could not load history"
                : `${formatCount(rows.length)} of ${formatCount(total)} requests`,
              live && !failed ? " in this run" : "",
            ),
          Segmented(h, {
            key: "order",
            label: "Order",
            value: model.filters.sort,
            items: SORTS.map((item) => ({
              value: item.value,
              label: item.label,
            })),
            onPick: (value) =>
              RequestLogMessage.PickedSort({
                sort: value === "slowest" ? "slowest" : "recent",
              }),
          }),
        ),
      h.div
        .class(
          "grid gap-3 border-b px-4 py-2 text-xs text-muted-foreground",
          columns(longWindow),
        )
        .children(
          h.span.class("truncate").children("Time"),
          h.span.class("truncate").children("Status"),
          h.span.class("truncate").children("Request"),
          h.span.class("truncate text-right").children("Took"),
          h.span.class("truncate max-md:hidden").children("Details"),
        ),
      rows.length === 0
        ? [
            Empty(
              h,
              emptyTitle,
              !loading && !filtered && live
                ? "Call your API and it will show up here."
                : undefined,
            ),
            filtered
              ? h.div
                  .class("flex justify-center pb-10")
                  .children(
                    Button(h, { variant: "outline", size: "sm" })
                      .on("click", RequestLogMessage.ClickedClearFilters())
                      .children("Clear filters"),
                  )
              : null,
          ]
        : h.div
            .class("max-h-[calc(100vh-12rem)] min-h-60 overflow-auto")
            .attr("role", "list")
            .children(
              rows.map((row) =>
                requestRow(h, {
                  row,
                  withDate: longWindow,
                  selected: row.traceId === traceId,
                  tagged,
                }),
              ),
            ),
      !live && rows.length < total
        ? h.div.class("flex justify-center border-t p-2").children(
            Button(h, { variant: "outline", size: "sm" })
              .disabled(pages?.more._tag === "Loading")
              .on("click", RequestLogMessage.ClickedShowMore())
              .children("Show more"),
          )
        : null,
    );

    const close = RequestLogMessage.ClickedBackdrop();
    return h.div.class("flex flex-col gap-4").children(
      toolbar,
      down.length > 0
        ? h.p
            .attr("role", "status")
            .class("-mt-2 text-xs text-destructive")
            .children(
              `${down.join(", ")} ${down.length === 1 ? "is" : "are"} unreachable: ${down.length === 1 ? "its" : "their"} requests are not shown.`,
            )
        : null,
      lookBack
        ? null
        : h.p
            .class("-mt-2 text-xs text-muted-foreground")
            .children(
              "Showing this run's requests. Start the dashboard with history on to look back over earlier ones.",
            ),
      h.div
        .class("grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4")
        .children(
          Metric(h, {
            icon: Activity,
            label: "Requests",
            value: summary ? formatCount(summary.total) : "—",
            note: filtered ? `${scope}, matching filters` : scope,
            spark: sparks.requests,
          }),
          Metric(h, {
            icon: TriangleAlert,
            label: "Error rate",
            value:
              summary && !noRequests
                ? formatPercent(failures / summary.total)
                : "—",
            ...(summary && !noRequests
              ? {
                  note: `${formatCount(summary.serverErrors)} server, ${formatCount(summary.clientErrors)} client`,
                }
              : {}),
            spark: sparks.errors,
          }),
          Metric(h, {
            icon: Timer,
            label: "Median duration",
            value:
              summary && !noRequests ? formatDuration(summary.medianMs) : "—",
            note: "of these requests",
          }),
          Metric(h, {
            icon: Gauge,
            label: "Slowest 5%",
            value: summary && !noRequests ? formatDuration(summary.p95Ms) : "—",
            note: "95th percentile",
          }),
        ),
      Panel(h).children(
        TimelineStrip(h, {
          key: "timeline",
          props: {
            buckets: volume ?? [],
            from: frame.from,
            to: frame.to,
            total,
            brushable: !live,
          },
          onEmit: {
            Brushed: ({ from, to }) =>
              RequestLogMessage.BrushedTimeline({ from, to }),
          },
        }),
      ),
      h.div
        .class(
          "grid items-start gap-4 lg:grid-cols-[230px_minmax(0,1fr)]",
          traceId !== undefined && "xl:grid-cols-[230px_minmax(0,1fr)_440px]",
        )
        .children(
          h.div
            .class(
              "lg:sticky lg:top-18 lg:max-h-[calc(100vh-6rem)] lg:overflow-auto",
              !model.showFilters && "max-lg:hidden",
            )
            .children(
              FacetPanel(h, {
                key: "facets",
                props: {
                  ...(facets ? { facets } : {}),
                  filters: { ...model.filters, query: model.typed },
                },
                onEmit: {
                  RequestedFilters: ({ filters }) =>
                    RequestLogMessage.RequestedFacetFilters({ filters }),
                },
              }),
            ),
          Panel(h).children(list),
          traceId === undefined
            ? null
            : h.div
                .attr("aria-hidden", "true")
                .on("click", close)
                .class(
                  "fixed inset-0 z-30 bg-background/60 backdrop-blur-sm xl:hidden",
                ),
          traceId === undefined
            ? null
            : RequestDrawer(h, {
                key: "drawer",
                props: {
                  traceId,
                  ...(selectedRow ? { row: selectedRow } : {}),
                  ...(liveTrace ? { live: liveTrace } : {}),
                  lookBack,
                  now,
                  className:
                    "fixed inset-y-0 right-0 z-40 w-[min(100vw,440px)] shadow-xl xl:sticky xl:top-18 xl:z-auto xl:max-h-[calc(100vh-6rem)] xl:w-auto xl:shadow-none",
                  theme,
                  production,
                },
                onEmit: {
                  RequestedClose: () =>
                    RequestLogMessage.RequestedCloseDrawer(),
                },
              }),
        ),
    );
  },
});

/** The log with the queries it shows provided. */
export const RequestLog = RequestLogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      HistoryTraces.layer,
      HistoryFacets.layer,
      HistoryVolume.layer,
      HistorySummary.layer,
    ),
  ),
);
