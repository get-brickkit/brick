import type { Attributes } from "@opentelemetry/api";
import {
  ATTR,
  SPAN,
  type FacetValue,
  type HistoryFacets,
  type HistorySummary,
  type HistoryTrace,
  type Outcome,
  type TraceSummary,
  type SpanEventRecord,
  type VolumeBucket,
} from "./dashboard-protocol";

/*
 * The request log's rules, as plain functions over rows: what a request's
 * outcome is, which rows a filter keeps, and the counts the log shows. The
 * page runs them over live requests; stored history runs the same rules in SQL
 * (dev-history.ts), and a test keeps the two in step.
 */

/** A response status at or above this is a server error; below it and at or above `CLIENT_ERROR`, a client error. */
export const SERVER_ERROR = 500;
export const CLIENT_ERROR = 400;

export function outcomeOf(
  row: Pick<TraceSummary, "status" | "httpStatus">,
): Outcome {
  const http = row.httpStatus ?? 0;
  if (row.status === "error" || http >= SERVER_ERROR) return "server";
  if (http >= CLIENT_ERROR) return "client";
  return "ok";
}

/**
 * Static files the app or the dashboard serves, and Brick's own health check:
 * traffic, not requests worth keeping a history of.
 */
export const UNLISTED_PATH_SQL = "path LIKE '/assets/%' OR path = '/_health'";

/**
 * Whether a trace is an HTTP request to list. A trace whose root is not a
 * server request (a schedule, a listener, a background transaction) has no
 * method, and static assets are left out.
 */
export function isListedRequest(trace: {
  method?: string | null;
  path?: string | null;
}): boolean {
  return (
    Boolean(trace.method) &&
    !trace.path?.startsWith("/assets/") &&
    trace.path !== "/_health"
  );
}

export function endpointOf(
  trace: Pick<TraceSummary, "method" | "route" | "name">,
): string {
  return trace.method && trace.route
    ? `${trace.method} ${trace.route}`
    : trace.name;
}

/** A live request as a log row; the same shape the history API returns. */
export function toRow(trace: TraceSummary): HistoryTrace {
  const { spans: _spans, ...row } = trace;
  return { ...row, endpoint: endpointOf(trace) };
}

export const OUTCOMES: readonly Outcome[] = ["ok", "client", "server"];

/** The filters of the request log, over a window, a page at a time. */
export interface HistoryQuery extends RowFilters {
  from: number;
  to: number;
  limit?: number | undefined;
  offset?: number | undefined;
}

/** A history query as the query string the history API takes. */
export function encodeHistoryQuery(query: HistoryQuery): URLSearchParams {
  const params = new URLSearchParams({
    from: String(query.from),
    to: String(query.to),
  });
  for (const endpoint of query.endpoints ?? [])
    params.append("endpoint", endpoint);
  for (const method of query.methods ?? []) params.append("method", method);
  for (const service of query.services ?? []) params.append("service", service);
  for (const outcome of query.outcomes ?? []) params.append("outcome", outcome);
  for (const instance of query.instances ?? [])
    params.append("instance", instance);
  if (query.minMs !== undefined) params.set("minMs", String(query.minMs));
  if (query.query) params.set("q", query.query);
  if (query.sort && query.sort !== "recent") params.set("sort", query.sort);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  return params;
}

/** The history query in a query string, parsed defensively: what `encodeHistoryQuery` wrote. */
export function decodeHistoryQuery(
  params: URLSearchParams,
  now = Date.now(),
): HistoryQuery {
  const integer = (name: string): number | undefined => {
    const raw = params.get(name);
    if (raw === null || raw.trim() === "") return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? Math.trunc(value) : undefined;
  };
  const all = (name: string): string[] | undefined => {
    const values = params.getAll(name).filter((value) => value !== "");
    return values.length > 0 ? values : undefined;
  };
  const to = integer("to") ?? now;
  return {
    to,
    // A week back by default.
    from: integer("from") ?? to - 7 * 86_400_000,
    endpoints: all("endpoint"),
    methods: all("method"),
    services: all("service"),
    instances: all("instance"),
    outcomes: all("outcome")?.filter((value): value is Outcome =>
      OUTCOMES.includes(value as Outcome),
    ),
    minMs: integer("minMs"),
    query: params.get("q") || undefined,
    sort: params.get("sort") === "slowest" ? "slowest" : "recent",
    limit: integer("limit"),
    offset: integer("offset"),
  };
}

/** A filter groups its values with OR; separate filters combine with AND. */
export interface RowFilters {
  endpoints?: string[] | undefined;
  methods?: string[] | undefined;
  services?: string[] | undefined;
  outcomes?: Outcome[] | undefined;
  /** The instances it came from, on a dashboard that copies its peers' history. */
  instances?: string[] | undefined;
  /** Only requests at least this slow, in milliseconds. */
  minMs?: number | undefined;
  /** Matches the endpoint, path, span name, action or failure message. */
  query?: string | undefined;
  sort?: "recent" | "slowest" | undefined;
}

export type Facet = keyof HistoryFacets;

/** The fields the search box looks in. */
export const SEARCHED: readonly (keyof HistoryTrace)[] = [
  "endpoint",
  "path",
  "name",
  "action",
  "message",
];

/** Whether `row` passes the filters, leaving out `skip` when counting its facet. */
export function matches(
  row: HistoryTrace,
  filters: RowFilters,
  skip?: Facet,
): boolean {
  const anyOf = (facet: Facet, values: string[] | undefined, value?: string) =>
    skip === facet ||
    !values?.length ||
    (value !== undefined && values.includes(value));
  if (!anyOf("endpoint", filters.endpoints, row.endpoint)) return false;
  if (!anyOf("method", filters.methods, row.method)) return false;
  if (!anyOf("service", filters.services, row.service)) return false;
  if (!anyOf("outcome", filters.outcomes, outcomeOf(row))) return false;
  // Live rows carry no instance (they are all this one's); history filters its own.
  if (
    row.instance !== undefined &&
    !anyOf("instance", filters.instances, row.instance)
  )
    return false;
  if (
    filters.minMs !== undefined &&
    filters.minMs > 0 &&
    (row.durationMs ?? 0) < filters.minMs
  )
    return false;
  const needle = filters.query?.trim().toLowerCase();
  if (needle)
    return SEARCHED.some((field) =>
      String(row[field] ?? "")
        .toLowerCase()
        .includes(needle),
    );
  return true;
}

/** Newest first, or slowest first and then newest. */
export function compareRows(
  sort: RowFilters["sort"],
): (a: HistoryTrace, b: HistoryTrace) => number {
  return sort === "slowest"
    ? (a, b) =>
        (b.durationMs ?? 0) - (a.durationMs ?? 0) || b.startMs - a.startMs
    : (a, b) => b.startMs - a.startMs;
}

export function applyFilters(
  rows: HistoryTrace[],
  filters: RowFilters,
): HistoryTrace[] {
  return rows
    .filter((row) => matches(row, filters))
    .sort(compareRows(filters.sort));
}

/** The most values a facet lists. */
export const MAX_FACET_VALUES = 30;

const FACET_VALUE: Record<Facet, (row: HistoryTrace) => string | undefined> = {
  outcome: outcomeOf,
  method: (row) => row.method,
  service: (row) => row.service,
  endpoint: (row) => row.endpoint,
  instance: (row) => row.instance,
};

/** Counts for each filter, as if that filter were not applied. */
export function computeFacets(
  rows: HistoryTrace[],
  filters: RowFilters,
): HistoryFacets {
  const count = (facet: Facet): FacetValue[] => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!matches(row, filters, facet)) continue;
      const value = FACET_VALUE[facet](row);
      if (value !== undefined) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, total]) => ({ value, count: total }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
      )
      .slice(0, MAX_FACET_VALUES);
  };
  const instance = count("instance");
  return {
    outcome: count("outcome"),
    method: count("method"),
    service: count("service"),
    endpoint: count("endpoint"),
    // Rows carry an instance only on a dashboard that copies its peers' history.
    ...(instance.length > 0 ? { instance } : {}),
  };
}

/** The width of each of `count` buckets across [from, to]: whole milliseconds, at least one. */
export const bucketSize = (from: number, to: number, count: number): number =>
  Math.max(Math.ceil((to - from) / count), 1);

/** Count rows into `count` equal time buckets across [from, to], by outcome. */
export function bucketRows(
  rows: HistoryTrace[],
  from: number,
  to: number,
  count: number,
): VolumeBucket[] {
  const size = bucketSize(from, to, count);
  const buckets: VolumeBucket[] = Array.from({ length: count }, (_, index) => ({
    start: from + index * size,
    ok: 0,
    client: 0,
    server: 0,
  }));
  for (const row of rows) {
    if (row.startMs < from || row.startMs > to) continue;
    const index = Math.floor((row.startMs - from) / size);
    buckets[Math.min(index, count - 1)]![outcomeOf(row)] += 1;
  }
  return buckets;
}

/** Linear-interpolated percentile of an ascending list; 0 for an empty list. */
export function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return (
    sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower)
  );
}

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** A line with no level, or one this does not know, is `info`, as the Logs view reads it. */
const levelOf = (value: unknown): LogLevel =>
  LOG_LEVELS.find((level) => level === value) ?? "info";

/** The line of a log search: which requests, and which of their lines. */
export interface LogSearch {
  /** The window is on when the request started. */
  from: number;
  to: number;
  /** Case-insensitive substring of the message. */
  query?: string;
  level?: LogLevel;
  service?: string;
  endpoint?: string;
}

/** One log line, with the request it belongs to. */
export interface LogLine {
  timeMs: number;
  level: LogLevel;
  message: string;
  traceId: string;
  endpoint: string;
  span: string;
  /** Where the line sits in its request, to order lines of the same millisecond. */
  spanIndex: number;
  eventIndex: number;
}

/** Newest first, then by request and position, so a page never repeats or skips a line. */
export function compareLogLines(a: LogLine, b: LogLine): number {
  return (
    b.timeMs - a.timeMs ||
    (a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0) ||
    a.spanIndex - b.spanIndex ||
    a.eventIndex - b.eventIndex
  );
}

/** The matching log lines of these requests, newest first. */
export function searchLogLines(
  traces: TraceSummary[],
  search: LogSearch,
): LogLine[] {
  const needle = search.query?.toLowerCase();
  const lines: LogLine[] = [];
  for (const trace of traces) {
    const endpoint = endpointOf(trace);
    if (
      trace.startMs < search.from ||
      trace.startMs > search.to ||
      (search.service !== undefined && trace.service !== search.service) ||
      (search.endpoint !== undefined && endpoint !== search.endpoint)
    )
      continue;
    for (const [spanIndex, span] of trace.spans.entries())
      for (const [eventIndex, event] of span.events.entries()) {
        if (event.name !== SPAN.logEvent) continue;
        const level = levelOf(event.attributes[ATTR.logLevel]);
        const message = String(event.attributes[ATTR.logMessage] ?? "");
        if (
          (search.level !== undefined && level !== search.level) ||
          (needle !== undefined && !message.toLowerCase().includes(needle))
        )
          continue;
        lines.push({
          timeMs: event.timeMs,
          level,
          message,
          traceId: trace.traceId,
          endpoint,
          span: span.name,
          spanIndex,
          eventIndex,
        });
      }
  }
  return lines.sort(compareLogLines);
}

export interface EndpointStats {
  endpoint: string;
  requests: number;
  serverErrors: number;
  avgMs: number;
  maxMs: number;
}

export function slowestEndpoints(
  rows: HistoryTrace[],
  limit: number,
): EndpointStats[] {
  const byEndpoint = new Map<
    string,
    { requests: number; serverErrors: number; totalMs: number; maxMs: number }
  >();
  for (const row of rows) {
    if (row.durationMs === undefined) continue;
    const stats = byEndpoint.get(row.endpoint) ?? {
      requests: 0,
      serverErrors: 0,
      totalMs: 0,
      maxMs: 0,
    };
    stats.requests += 1;
    if (outcomeOf(row) === "server") stats.serverErrors += 1;
    stats.totalMs += row.durationMs;
    stats.maxMs = Math.max(stats.maxMs, row.durationMs);
    byEndpoint.set(row.endpoint, stats);
  }
  return [...byEndpoint.entries()]
    .map(([endpoint, { totalMs, ...stats }]) => ({
      endpoint,
      ...stats,
      avgMs: totalMs / stats.requests,
    }))
    .sort((a, b) => b.avgMs - a.avgMs || b.requests - a.requests)
    .slice(0, limit);
}

/** The numbers for the cards at the top of the log, for these requests. */
export function summarizeRows(rows: HistoryTrace[]): HistorySummary {
  let clientErrors = 0;
  let serverErrors = 0;
  const durations: number[] = [];
  for (const row of rows) {
    const outcome = outcomeOf(row);
    if (outcome === "client") clientErrors += 1;
    if (outcome === "server") serverErrors += 1;
    if (row.durationMs !== undefined) durations.push(row.durationMs);
  }
  durations.sort((a, b) => a - b);
  return {
    total: rows.length,
    clientErrors,
    serverErrors,
    medianMs: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
  };
}

const CSV_COLUMNS = [
  "time",
  "method",
  "route",
  "path",
  "status",
  "outcome",
  "duration_ms",
  "service",
  "action",
  "message",
  "trace_id",
] as const;

function csvCell(value: string | number | undefined): string {
  if (value === undefined) return "";
  const text = String(value);
  // Quote anything a spreadsheet could split on, and defuse formulas.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Requests as CSV with a header row, for the dashboard's export. */
export function tracesToCsv(traces: HistoryTrace[]): string {
  // Rows carry an instance only on a dashboard that copies its peers' history.
  const tagged = traces.some((trace) => trace.instance !== undefined);
  const lines = traces.map((trace) =>
    [
      ...(tagged ? [trace.instance] : []),
      new Date(trace.startMs).toISOString(),
      trace.method,
      trace.route,
      trace.path,
      trace.httpStatus ?? trace.status,
      outcomeOf(trace),
      trace.durationMs === undefined ? undefined : trace.durationMs.toFixed(3),
      trace.service,
      trace.action,
      trace.message,
      trace.traceId,
    ]
      .map(csvCell)
      .join(","),
  );
  const header = tagged ? ["instance", ...CSV_COLUMNS] : CSV_COLUMNS;
  return [header.join(","), ...lines].join("\n") + "\n";
}

/** A string attribute, or undefined when it is missing or of another type. */
export function stringAttribute(
  attributes: Attributes | undefined,
  key: string,
): string | undefined {
  const value = attributes?.[key];
  return typeof value === "string" ? value : undefined;
}

/** The attributes of the exception a span recorded, if it recorded one. */
export function findException(
  events: SpanEventRecord[],
): Attributes | undefined {
  return events.find((event) => event.name === SPAN.exceptionEvent)?.attributes;
}

/** The span that ran the request's action, when it ran one. */
export function actionSpan<T extends { name: string }>(
  spans: readonly T[],
): T | undefined {
  return spans.find((span) => span.name.startsWith(SPAN.actionPrefix));
}
