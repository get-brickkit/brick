/*
 * What actions, tools, and endpoints logged with `ctx.logger` (or `console`)
 * while handling this run's requests, newest first. Finding one line is the
 * point: a search with phrases, `level:`, `route:`, `action:`, and `trace:`,
 * counts at each level, how far back to look, and a pause so the list holds
 * still while it is read. Each line links to its request.
 */
import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { ToggleGroup } from "@effect/ui-kit";
import { Clock, Effect, Schema, Stream } from "effect";
import { Pause, Play, Search, X } from "lucide";
import type { TraceSummary } from "../../src/dashboard-protocol";
import { LogEntrySchema, LogRow } from "../components/log-row";
import { Segmented } from "../components/segmented";
import { DashboardProvider } from "../dashboard-provider";
import { formatCount } from "../format";
import {
  collectLogs,
  LOG_LEVELS,
  LOG_SINCE,
  parseStoredLevels,
  searchLogs,
  withToken,
  type LogLevel,
  type LogSince,
} from "../logs";
import { Button, Empty, icon, Input, PageHeader, Panel } from "../ui";

/** The newest lines kept to search through. */
const LIMIT = 2000;
/** Rows drawn at first, and added by each "Show more". */
const PAGE = 150;
/** How often "how far back" moves forward with the clock. */
const CLOCK_EVERY = "5 seconds";

const LEVELS_KEY = "brick-dashboard-logs-levels";
const SINCE_KEY = "brick-dashboard-logs-since";

/** localStorage, which a private window or blocked site data can refuse. */
const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const storedSince = (): LogSince => {
  const value = stored(SINCE_KEY);
  return LOG_SINCE.find((item) => item.value === value)?.value ?? "all";
};

const LevelNames = Schema.Literals(["debug", "info", "warn", "error"]);
const SinceNames = Schema.Literals(["all", "5m", "15m", "1h"]);

export const LogsViewMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { query: Schema.String },
  PressedEscapeInSearch: {},
  ClickedClearSearch: {},
  PickedSince: { since: Schema.String },
  ToggledLevels: { levels: Schema.Array(Schema.String) },
  ClickedPause: {},
  ClickedResume: {},
  ClickedShowMore: {},
  ClickedClearFilters: {},
  RequestedRequestFilterLogRow: { traceId: Schema.String },
  /** The time, while "how far back" is in force and the list is moving. */
  Ticked: { now: Schema.Number },
});

export const PersistLogPrefs = Command.make(
  "PersistLogPrefs",
  { args: { levels: Schema.Array(LevelNames), since: SinceNames } },
  ({ levels, since }) =>
    Effect.sync(() => {
      try {
        localStorage.setItem(LEVELS_KEY, levels.join(","));
        localStorage.setItem(SINCE_KEY, since);
      } catch {
        // The choice just is not kept.
      }
    }).pipe(Effect.as(Component.noop)),
);

/** The lines of the requests kept, built again only when the requests change. */
let lastTraces: TraceSummary[] | undefined;
let lastLines: ReturnType<typeof collectLogs> = [];
const linesOf = (traces: TraceSummary[]) => {
  if (lastTraces !== traces) {
    lastTraces = traces;
    lastLines = collectLogs(traces, LIMIT);
  }
  return lastLines;
};

const TOGGLE =
  "group/toggle inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-input bg-transparent px-2.5 text-sm font-medium whitespace-nowrap transition-all outline-none hover:bg-muted hover:text-foreground focus:z-10 focus-visible:z-10 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-pressed:bg-muted";

const LogsViewDef = Html.component({
  name: "LogsView",
  props: Schema.Struct({}),
  model: Schema.Struct({
    query: Schema.String,
    levels: Schema.Array(LevelNames),
    since: SinceNames,
    /** Rows drawn: a page, and a page more for each "Show more". */
    limit: Schema.Number,
    /** The lines as they were when the list was paused; `null` while it follows. */
    frozen: Schema.NullOr(Schema.Array(LogEntrySchema)),
    /** The time "how far back" counts from; it stands still while paused. */
    now: Schema.Number,
  }),
  message: LogsViewMessage,
  reads: { dashboard: DashboardProvider },
  // A search is for the moment; the levels and the range are kept in storage.
  restore: false,
});

export const LogsView = LogsViewDef.make({
  // shortcut: `init` has no clock, so the first `now` is the system's; the
  // subscription's ticks are the clock service's.
  init: () => ({
    query: "",
    levels: parseStoredLevels(stored(LEVELS_KEY)),
    since: storedSince(),
    limit: PAGE,
    frozen: null,
    now: Date.now(),
  }),
  update: ($, message) => {
    // A new search starts again from the first page.
    const searched = (query: string) => $.evolve({ query, limit: PAGE });
    return LogsViewMessage.match(message, {
      UpdatedQuery: ({ query }) => searched(query),
      PressedEscapeInSearch: () => searched(""),
      ClickedClearSearch: () => searched(""),
      PickedSince: ({ since }) => {
        const picked = LOG_SINCE.find((item) => item.value === since);
        return picked === undefined
          ? $.model
          : $.evolve({ since: picked.value, limit: PAGE }).run(
              PersistLogPrefs.make({
                levels: $.model.levels,
                since: picked.value,
              }),
            );
      },
      ToggledLevels: ({ levels }) => {
        const next = LOG_LEVELS.filter((level) => levels.includes(level));
        return $.evolve({ levels: next, limit: PAGE }).run(
          PersistLogPrefs.make({ levels: next, since: $.model.since }),
        );
      },
      ClickedPause: () =>
        $.evolve({ frozen: linesOf($.reads.dashboard.traces) }),
      ClickedResume: () => $.evolve({ frozen: null }),
      ClickedShowMore: () => $.evolve({ limit: (limit) => limit + PAGE }),
      ClickedClearFilters: () =>
        $.evolve({
          query: "",
          levels: [...LOG_LEVELS],
          since: "all",
          limit: PAGE,
        }).run(PersistLogPrefs.make({ levels: [...LOG_LEVELS], since: "all" })),
      RequestedRequestFilterLogRow: ({ traceId }) =>
        searched(withToken($.model.query, `trace:${traceId.slice(0, 8)}`)),
      Ticked: ({ now }) => $.evolve({ now }),
    });
  },
  subscriptions: ({ model }) => [
    // Only a moving range needs the clock, and a paused list stands still.
    model.since !== "all" &&
      model.frozen === null &&
      Subscription.make("clock", model.since, () =>
        Stream.fromEffect(Clock.currentTimeMillis).pipe(
          Stream.concat(
            Stream.tick(CLOCK_EVERY).pipe(
              Stream.mapEffect(() => Clock.currentTimeMillis),
            ),
          ),
          Stream.map((now) => LogsViewMessage.Ticked({ now })),
        ),
      ),
  ],
  view: (h, model) => {
    const live = linesOf(h.reads.dashboard.traces);
    const source = model.frozen ?? live;
    const fresh = (() => {
      if (model.frozen === null) return 0;
      const seen = new Set(model.frozen.map((entry) => entry.id));
      return live.filter((entry) => !seen.has(entry.id)).length;
    })();
    const sinceMs =
      LOG_SINCE.find((item) => item.value === model.since)?.ms ?? Infinity;
    const { shown, counts, terms, narrowed } = searchLogs(source, {
      query: model.query,
      levels: model.levels,
      cutoff: model.now - sinceMs,
    });
    const paused = model.frozen !== null;

    const code = (text: string) => h.code.class("font-mono").children(text);
    return h.div.class("flex flex-col gap-4").children(
      PageHeader(h, {
        title: "Logs",
        description: "What actions and tools log, newest first",
        actions: Button(h, { variant: "outline" })
          .attr("aria-pressed", paused ? "true" : "false")
          .on(
            "click",
            paused
              ? LogsViewMessage.ClickedResume()
              : LogsViewMessage.ClickedPause(),
          )
          .children(
            icon(h, paused ? Play : Pause),
            paused
              ? fresh > 0
                ? `Resume (${formatCount(fresh)} new)`
                : "Resume"
              : "Pause",
          ),
      }),
      h.div.class("flex flex-wrap items-center gap-2").children(
        h.div.class("relative min-w-60 flex-1").children(
          icon(
            h,
            Search,
            "pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground",
          ),
          Input(h)
            .attr("type", "search")
            .attr(
              "placeholder",
              'Search: words, "exact phrase", level:error, route:/api, trace:2ef0…',
            )
            .attr("aria-label", "Search logs")
            .class("pr-8 pl-8 [&::-webkit-search-cancel-button]:hidden")
            .value(model.query)
            .on("input", ({ value }) =>
              LogsViewMessage.UpdatedQuery({ query: value }),
            )
            .on("keydown", ({ key }) =>
              key === "Escape"
                ? LogsViewMessage.PressedEscapeInSearch()
                : undefined,
            ),
          model.query
            ? h.button
                .attr("type", "button")
                .attr("aria-label", "Clear search")
                .on("click", LogsViewMessage.ClickedClearSearch())
                .class(
                  "absolute top-1.5 right-1.5 grid size-5 cursor-pointer place-items-center rounded-sm text-muted-foreground hover:text-foreground",
                )
                .children(icon(h, X, "size-3.5"))
            : null,
        ),
        Segmented(h, {
          key: "since",
          label: "How far back",
          value: model.since,
          items: LOG_SINCE.map(({ value, label }) => ({ value, label })),
          onPick: (since) => LogsViewMessage.PickedSince({ since }),
        }),
        ToggleGroup(h, {
          key: "levels",
          props: {
            multiple: true,
            value: [...model.levels],
            items: LOG_LEVELS.map((value) => ({ value })),
          },
          onEmit: ({ value }) =>
            LogsViewMessage.ToggledLevels({ levels: value }),
          view: (toggleGroup) =>
            toggleGroup
              .root(
                h.div
                  .attr("aria-label", "Levels")
                  .class("flex w-fit flex-row items-center gap-2 rounded-lg"),
              )
              .children(
                LOG_LEVELS.map((level: LogLevel) =>
                  toggleGroup
                    .item({
                      element: h.button.key(level).class(TOGGLE),
                      value: level,
                    })
                    .children(
                      h.span.class("capitalize").children(level),
                      h.span
                        .class("text-xs text-muted-foreground tabular-nums")
                        .children(formatCount(counts[level])),
                    ),
                ),
              ),
        }),
      ),
      h.p
        .class("-mt-2 text-xs text-muted-foreground")
        .children(
          "Words must all appear; ",
          code('"in quotes"'),
          " is an exact phrase; ",
          code("-word"),
          " leaves lines out. Fields: ",
          code("level:"),
          " ",
          code("route:"),
          " ",
          code("action:"),
          " ",
          code("method:"),
          " ",
          code("trace:"),
        ),
      Panel(h).children(
        live.length === 0 && !paused
          ? Empty(
              h,
              "Nothing logged yet",
              "Call ctx.logger.info(…) or console.log(…) in an action or tool, with telemetry on, and send a request that runs it",
            )
          : shown.length === 0
            ? h.div
                .class(
                  "grid place-items-center gap-3 px-4 py-12 text-center text-sm text-muted-foreground",
                )
                .children(
                  h.div("No lines match"),
                  narrowed || model.since !== "all"
                    ? Button(h, { variant: "outline", size: "sm" })
                        .on("click", LogsViewMessage.ClickedClearFilters())
                        .children("Clear search and filters")
                    : null,
                )
            : [
                h.div
                  .key("summary")
                  .class(
                    "flex items-center justify-between gap-3 border-b px-4 py-2 text-xs text-muted-foreground",
                  )
                  .children(
                    h.span(
                      shown.length === source.length
                        ? `${formatCount(shown.length)} lines`
                        : `${formatCount(shown.length)} of ${formatCount(source.length)} lines`,
                      source.length === LIMIT
                        ? ` (the newest ${formatCount(LIMIT)})`
                        : "",
                    ),
                    paused
                      ? h.span("Paused: the list is not following new lines")
                      : null,
                  ),
                ...shown.slice(0, model.limit).map((entry) =>
                  LogRow(h, {
                    key: entry.id,
                    props: { entry, terms },
                    onEmit: {
                      RequestedRequestFilter: ({ traceId }) =>
                        LogsViewMessage.RequestedRequestFilterLogRow({
                          traceId,
                        }),
                    },
                  }),
                ),
                shown.length > model.limit
                  ? h.div
                      .key("more")
                      .class("flex justify-center border-t p-2")
                      .children(
                        Button(h, { variant: "outline", size: "sm" })
                          .on("click", LogsViewMessage.ClickedShowMore())
                          .children(
                            `Show ${formatCount(Math.min(PAGE, shown.length - model.limit))} more of ${formatCount(shown.length - model.limit)}`,
                          ),
                      )
                  : null,
              ],
      ),
    );
  },
});
