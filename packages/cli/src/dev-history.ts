import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ATTR,
  HISTORY_PAGE_SIZE,
  SPAN,
  type FacetValue,
  type HistoryFacets,
  type HistoryInfo,
  type HistorySummary,
  type HistoryTrace,
  type Outcome,
  type SpanOutcome,
  type TraceSummary,
  type VolumeBucket,
} from "./dashboard-protocol";
import {
  bucketSize,
  CLIENT_ERROR,
  endpointOf,
  isListedRequest,
  LOG_LEVELS,
  MAX_FACET_VALUES,
  percentile,
  SEARCHED,
  SERVER_ERROR,
  tracesToCsv,
  UNLISTED_PATH_SQL,
  type EndpointStats,
  type Facet,
  type HistoryQuery,
  type LogLevel,
  type LogLine,
  type LogSearch,
} from "./dashboard-query";

const DAY_MS = 86_400_000;
const MAX_TRACES = 100_000;
const FLUSH_MS = 250;
const PRUNE_MS = 30 * 60_000;
const VOLUME_BUCKETS = 48;
const MAX_LIMIT = 500;
const MAX_EXPORT_ROWS = 100_000;
/** A log search reads the spans of this many requests, the newest of its window. */
export const MAX_SCANNED_REQUESTS = 20_000;
/** A text search reads at most this many log lines, newest first, of those requests. */
export const MAX_SCANNED_LOG_LINES = 100_000;

interface Statement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

/**
 * SQLite from whichever runtime is running: `bun:sqlite` under Bun, and
 * `node:sqlite` under Node, which is what runs Vite's dev server. Both are
 * imported by a variable name so bundlers leave them alone.
 */
async function openDatabase(file: string): Promise<Database> {
  if (typeof Bun !== "undefined") {
    const specifier = "bun:sqlite";
    const { Database } = (await import(specifier)) as {
      Database: new (file: string, options: { create: boolean }) => Database;
    };
    return new Database(file, { create: true });
  }
  const specifier = "node:sqlite";
  // Node prints an experimental-feature warning when this module loads. It is
  // stable enough for a local log, and the warning would only confuse.
  const emit = process.emitWarning;
  process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    if (typeof warning === "string" && warning.includes("SQLite")) return;
    return (emit as (...args: unknown[]) => void).call(
      process,
      warning,
      ...rest,
    );
  }) as typeof process.emitWarning;
  try {
    const { DatabaseSync } = (await import(specifier)) as {
      DatabaseSync: new (file: string) => Database;
    };
    return new DatabaseSync(file);
  } finally {
    process.emitWarning = emit;
  }
}

export interface OpenHistoryOptions {
  /** The project folder; the database lives in `.brick/` inside it. */
  directory: string;
  /** How long to keep requests. Zero or less turns history off. */
  days: number;
  warn?: (message: string) => void;
  /** This instance's name (`dashboard.name`); default `"local"`. */
  instance?: string;
  /**
   * It copies its peers' history (`dashboard.peers`): rows then carry the
   * instance that served them. A history that holds copies from before does too.
   */
  copiesPeers?: boolean;
}

/**
 * Open the request history, or return undefined when it is turned off or this
 * runtime has no SQLite. Never throws: the dashboard works without history.
 */
export async function openHistory(
  options: OpenHistoryOptions,
): Promise<DevHistory | undefined> {
  if (!(options.days > 0)) return undefined;
  try {
    const folder = join(options.directory, ".brick");
    mkdirSync(folder, { recursive: true });
    // Requests can hold SQL text and error details, so never let them be
    // committed by accident.
    const ignore = join(folder, ".gitignore");
    if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
    const database = await openDatabase(join(folder, "telemetry.sqlite"));
    return new DevHistory(
      database,
      options.days,
      options.warn,
      options.instance,
      options.copiesPeers,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    options.warn?.(
      `[Brick-TS] Request history is unavailable (${reason}). It needs Bun, or Node 22.5 or later. Continuing without it.`,
    );
    return undefined;
  }
}

const text = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : String(value);
const number = (value: unknown): number | undefined =>
  value === null || value === undefined ? undefined : Number(value);

const LOG_LEVEL_SQL = `CASE WHEN json_extract(event.value, '$.attributes."${ATTR.logLevel}"') IN (${LOG_LEVELS.map((level) => `'${level}'`).join(", ")})
  THEN json_extract(event.value, '$.attributes."${ATTR.logLevel}"') ELSE 'info' END`;
const LOG_MESSAGE_SQL = `COALESCE(json_extract(event.value, '$.attributes."${ATTR.logMessage}"'), '')`;

/** Each row's outcome, by the rules of `outcomeOf`. */
const OUTCOME_CASE = `CASE
  WHEN status = 'error' OR http_status >= ${SERVER_ERROR} THEN 'server'
  WHEN http_status >= ${CLIENT_ERROR} THEN 'client'
  ELSE 'ok' END`;

const FACET_COLUMNS: Record<Exclude<Facet, "instance">, string> = {
  outcome: OUTCOME_CASE,
  method: "method",
  service: "service",
  endpoint: "endpoint",
};

/** When a stored request finished, the order and cursor of `syncTraces`. */
const FINISHED_SQL = "COALESCE(end_ms, start_ms)";

/** The WHERE clause for a query, leaving out one filter when counting its facet. */
function filterSql(
  query: HistoryQuery,
  skip?: Facet,
  /** The instance of a row, when the history holds its peers' too. */
  instanceSql?: string,
): { sql: string; params: unknown[] } {
  const clauses = ["start_ms >= ?", "start_ms <= ?"];
  const params: unknown[] = [query.from, query.to];
  const anyOf = (column: string, values: string[] | undefined) => {
    if (!values || values.length === 0) return;
    clauses.push(`${column} IN (${values.map(() => "?").join(", ")})`);
    params.push(...values);
  };
  if (skip !== "endpoint") anyOf("endpoint", query.endpoints);
  if (skip !== "method") anyOf("method", query.methods);
  if (skip !== "service") anyOf("service", query.services);
  if (skip !== "outcome") anyOf(OUTCOME_CASE, query.outcomes);
  if (instanceSql && skip !== "instance") anyOf(instanceSql, query.instances);
  if (query.minMs !== undefined && query.minMs > 0) {
    clauses.push("duration_ms >= ?");
    params.push(query.minMs);
  }
  const needle = query.query?.trim();
  if (needle) {
    const pattern = `%${needle.replace(/[\\%_]/g, "\\$&")}%`;
    clauses.push(
      `(${SEARCHED.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")})`,
    );
    params.push(...SEARCHED.map(() => pattern));
  }
  return { sql: clauses.join(" AND "), params };
}

const orderSql = (sort: HistoryQuery["sort"]) =>
  sort === "slowest" ? "duration_ms DESC, start_ms DESC" : "start_ms DESC";

const BASE_COLUMNS = `trace_id, name, endpoint, method, route, path, http_status, generation,
  start_ms, end_ms, duration_ms, status, truncated, service, action, message`;

function toHistoryTrace(row: Record<string, unknown>): HistoryTrace {
  return {
    traceId: String(row.trace_id),
    name: String(row.name),
    endpoint: String(row.endpoint),
    method: text(row.method),
    route: text(row.route),
    path: text(row.path),
    httpStatus: number(row.http_status),
    generation: Number(row.generation),
    startMs: Number(row.start_ms),
    endMs: number(row.end_ms),
    durationMs: number(row.duration_ms),
    status: String(row.status) as SpanOutcome,
    truncated: Number(row.truncated) === 1,
    service: text(row.service),
    action: text(row.action),
    message: text(row.message),
    ...(row.instance_name !== undefined
      ? { instance: String(row.instance_name) }
      : {}),
  };
}

/** A request's columns, in the order the inserts name them. */
const traceValues = (trace: TraceSummary) =>
  [
    trace.traceId,
    trace.name,
    endpointOf(trace),
    trace.method ?? null,
    trace.route ?? null,
    trace.path ?? null,
    trace.httpStatus ?? null,
    trace.generation,
    trace.startMs,
    trace.endMs ?? null,
    trace.durationMs ?? null,
    trace.status,
    trace.truncated ? 1 : 0,
    JSON.stringify(trace.spans),
    trace.service ?? null,
    trace.action ?? null,
    trace.message ?? null,
  ] as const;

/**
 * Requests kept on disk between runs, for looking back over weeks
 * instead of the last few minutes. Writes are batched; reads see them.
 */
export class DevHistory {
  readonly days: number;
  readonly #database: Database;
  readonly #pendingTraces = new Map<string, TraceSummary>();
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #pruneTimer: ReturnType<typeof setInterval>;
  #closed = false;
  readonly #warn?: (message: string) => void;
  /** Failure kinds already reported: one warning each, not one per batch. */
  readonly #warned = new Set<string>();
  /** A row's instance: its own are stored without one. Set when it copies peers. */
  readonly #instanceSql: string | undefined;
  readonly #columns: string;

  constructor(
    database: Database,
    days: number,
    warn?: (message: string) => void,
    instance?: string,
    copiesPeers = false,
  ) {
    this.#database = database;
    this.days = days;
    this.#warn = warn;
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS traces (
        trace_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        method TEXT,
        route TEXT,
        path TEXT,
        http_status INTEGER,
        generation INTEGER NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER,
        duration_ms REAL,
        status TEXT NOT NULL,
        truncated INTEGER NOT NULL,
        spans TEXT NOT NULL,
        service TEXT,
        action TEXT,
        message TEXT
      );
      CREATE INDEX IF NOT EXISTS traces_start ON traces (start_ms);
      CREATE INDEX IF NOT EXISTS traces_endpoint ON traces (endpoint, start_ms);
      -- Earlier versions kept failures here; nothing reads them now.
      DROP TABLE IF EXISTS failures;
      -- How far the copy of each peer's history has got (dashboard.peers).
      CREATE TABLE IF NOT EXISTS peer_cursors (
        name TEXT PRIMARY KEY,
        after_ms INTEGER NOT NULL,
        after_id TEXT NOT NULL
      );
    `);
    this.#addMissingColumns();
    database.exec(
      `CREATE INDEX IF NOT EXISTS traces_finished ON traces (instance, ${FINISHED_SQL}, trace_id)`,
    );
    // Rows copied from peers that are no longer configured stay tagged until pruned.
    const tagged =
      copiesPeers ||
      Boolean(
        database
          .prepare("SELECT 1 FROM traces WHERE instance IS NOT NULL LIMIT 1")
          .get(),
      );
    const name = tagged ? (instance ?? "local") : undefined;
    // The name is checked to be letters, digits, `-` and `_` (`dashboard.name`).
    this.#instanceSql =
      name === undefined ? undefined : `COALESCE(instance, '${name}')`;
    this.#columns = this.#instanceSql
      ? `${BASE_COLUMNS}, ${this.#instanceSql} AS instance_name`
      : BASE_COLUMNS;
    // Earlier versions kept every root span, and static assets, as requests.
    this.#dropUnlisted();
    this.prune();
    this.#pruneTimer = setInterval(() => this.prune(), PRUNE_MS);
    this.#pruneTimer.unref?.();
  }

  #dropUnlisted(): void {
    try {
      this.#database
        .prepare(
          `DELETE FROM traces WHERE method IS NULL OR ${UNLISTED_PATH_SQL}`,
        )
        .run();
    } catch (error) {
      this.#warnOnce("clean up", error);
    }
  }

  /** A folder from an earlier version has the table without the newer columns. */
  #addMissingColumns(): void {
    const present = new Set(
      this.#database
        .prepare("PRAGMA table_info(traces)")
        .all()
        .map((column) => String(column.name)),
    );
    // `instance` is set only on rows copied from a peer.
    for (const column of ["service", "action", "message", "instance"]) {
      if (!present.has(column)) {
        this.#database.exec(`ALTER TABLE traces ADD COLUMN ${column} TEXT`);
      }
    }
  }

  /** Queue a finished request. A later save of the same request replaces it. */
  saveTrace(trace: TraceSummary): void {
    if (this.#closed || !isListedRequest(trace)) return;
    this.#pendingTraces.set(trace.traceId, trace);
    this.#scheduleFlush();
  }

  #scheduleFlush(): void {
    if (this.#flushTimer) return;
    this.#flushTimer = setTimeout(() => this.flush(), FLUSH_MS);
    this.#flushTimer.unref?.();
  }

  flush(): void {
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    if (this.#closed || this.#pendingTraces.size === 0) return;
    const traces = [...this.#pendingTraces.values()];
    this.#pendingTraces.clear();
    try {
      this.#database.exec("BEGIN");
      const saveTrace = this.#database.prepare(
        `INSERT OR REPLACE INTO traces (trace_id, name, endpoint, method, route, path,
          http_status, generation, start_ms, end_ms, duration_ms, status, truncated, spans,
          service, action, message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const trace of traces) saveTrace.run(...traceValues(trace));
      this.#database.exec("COMMIT");
    } catch (error) {
      // A failed write loses a batch of history; it must not break the app.
      this.#warnOnce("save requests to", error);
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        // Nothing was open.
      }
    }
  }

  /** Drop what is past retention, then the oldest beyond the size cap. */
  prune(now = Date.now()): void {
    if (this.#closed) return;
    try {
      const cutoff = now - this.days * DAY_MS;
      this.#database
        .prepare("DELETE FROM traces WHERE start_ms < ?")
        .run(cutoff);
      const count = Number(
        this.#database.prepare("SELECT COUNT(*) AS n FROM traces").get()?.n ??
          0,
      );
      if (count > MAX_TRACES) {
        this.#database
          .prepare(
            "DELETE FROM traces WHERE trace_id IN (SELECT trace_id FROM traces ORDER BY start_ms ASC LIMIT ?)",
          )
          .run(count - MAX_TRACES);
      }
    } catch (error) {
      // Pruning is housekeeping; try again next time.
      this.#warnOnce("prune", error);
    }
  }

  #warnOnce(action: string, error: unknown): void {
    if (this.#warned.has(action)) return;
    this.#warned.add(action);
    const reason = error instanceof Error ? error.message : String(error);
    this.#warn?.(
      `[Brick-TS] Could not ${action} the request history (${reason}).`,
    );
  }

  info(): HistoryInfo {
    this.flush();
    const row = this.#database
      .prepare("SELECT COUNT(*) AS n, MIN(start_ms) AS oldest FROM traces")
      .get();
    return {
      days: this.days,
      count: Number(row?.n ?? 0),
      oldestMs: number(row?.oldest),
    };
  }

  /** Matching requests, without spans, and how many match in total. */
  traces(query: HistoryQuery): { total: number; traces: HistoryTrace[] } {
    this.flush();
    const { sql, params } = filterSql(query, undefined, this.#instanceSql);
    const total = Number(
      this.#database
        .prepare(`SELECT COUNT(*) AS n FROM traces WHERE ${sql}`)
        .get(...params)?.n ?? 0,
    );
    const limit = Math.min(
      Math.max(query.limit ?? HISTORY_PAGE_SIZE, 1),
      MAX_LIMIT,
    );
    const offset = Math.max(query.offset ?? 0, 0);
    const rows = this.#database
      .prepare(
        `SELECT ${this.#columns}
         FROM traces WHERE ${sql} ORDER BY ${orderSql(query.sort)} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);
    return { total, traces: rows.map(toHistoryTrace) };
  }

  /** Counts for each filter over the range, ignoring that filter's own choice. */
  facets(query: HistoryQuery): HistoryFacets {
    this.flush();
    const count = (facet: Facet, column: string): FacetValue[] => {
      const { sql, params } = filterSql(query, facet, this.#instanceSql);
      return this.#database
        .prepare(
          `SELECT ${column} AS value, COUNT(*) AS n FROM traces
           WHERE ${sql} AND ${column} IS NOT NULL
           GROUP BY value ORDER BY n DESC, value ASC LIMIT ?`,
        )
        .all(...params, MAX_FACET_VALUES)
        .map((row) => ({ value: String(row.value), count: Number(row.n) }));
    };
    const facets: HistoryFacets = {
      outcome: count("outcome", FACET_COLUMNS.outcome),
      method: count("method", FACET_COLUMNS.method),
      service: count("service", FACET_COLUMNS.service),
      endpoint: count("endpoint", FACET_COLUMNS.endpoint),
    };
    return this.#instanceSql
      ? { ...facets, instance: count("instance", this.#instanceSql) }
      : facets;
  }

  /** Matching requests per time bucket across the range, by outcome. */
  volume(query: HistoryQuery, buckets = VOLUME_BUCKETS): VolumeBucket[] {
    this.flush();
    const { sql, params } = filterSql(query, undefined, this.#instanceSql);
    const bucketMs = bucketSize(query.from, query.to, buckets);
    const result: VolumeBucket[] = Array.from(
      { length: buckets },
      (_, index) => ({
        start: query.from + index * bucketMs,
        ok: 0,
        client: 0,
        server: 0,
      }),
    );
    const rows = this.#database
      .prepare(
        `SELECT CAST((start_ms - ?) / ? AS INTEGER) AS bucket, ${OUTCOME_CASE} AS outcome,
           COUNT(*) AS n
         FROM traces WHERE ${sql} GROUP BY bucket, outcome`,
      )
      .all(query.from, bucketMs, ...params);
    for (const row of rows) {
      const bucket =
        result[Math.min(Math.max(Number(row.bucket), 0), buckets - 1)];
      const outcome = String(row.outcome) as Outcome;
      if (bucket) bucket[outcome] += Number(row.n);
    }
    return result;
  }

  /** Every matching request, newest first, as CSV for a spreadsheet. */
  exportCsv(query: HistoryQuery): string {
    this.flush();
    const { sql, params } = filterSql(query, undefined, this.#instanceSql);
    const rows = this.#database
      .prepare(
        `SELECT ${this.#columns}
         FROM traces WHERE ${sql} ORDER BY ${orderSql(query.sort)} LIMIT ?`,
      )
      .all(...params, MAX_EXPORT_ROWS);
    return tracesToCsv(rows.map(toHistoryTrace));
  }

  trace(traceId: string): TraceSummary | undefined {
    this.flush();
    const row = this.#database
      .prepare(`SELECT ${this.#columns}, spans FROM traces WHERE trace_id = ?`)
      .get(traceId);
    if (!row) return undefined;
    const { endpoint: _endpoint, ...trace } = toHistoryTrace(row);
    return { ...trace, spans: JSON.parse(String(row.spans)) };
  }

  /** How many requests match, how many failed, and how long they took. */
  summary(query: HistoryQuery): HistorySummary {
    this.flush();
    const { sql, params } = filterSql(query, undefined, this.#instanceSql);
    let total = 0;
    let clientErrors = 0;
    let serverErrors = 0;
    const counts = this.#database
      .prepare(
        `SELECT ${OUTCOME_CASE} AS outcome, COUNT(*) AS n
         FROM traces WHERE ${sql} GROUP BY outcome`,
      )
      .all(...params);
    for (const row of counts) {
      const n = Number(row.n);
      total += n;
      if (row.outcome === "client") clientErrors = n;
      if (row.outcome === "server") serverErrors = n;
    }
    const durations = this.#database
      .prepare(
        `SELECT duration_ms FROM traces
         WHERE ${sql} AND duration_ms IS NOT NULL ORDER BY duration_ms`,
      )
      .all(...params)
      .map((row) => Number(row.duration_ms));
    return {
      total,
      clientErrors,
      serverErrors,
      medianMs: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
    };
  }

  /**
   * Log lines (span events named `log`) of the requests in a window, newest
   * first, found with SQLite's JSON functions over each request's stored spans.
   * Only the newest `MAX_SCANNED_REQUESTS` requests of the window are searched;
   * `requestsInWindow` says how many it held. SQLite's `LIKE` folds only
   * ASCII, so text is matched here, as the in-memory search does, over at most
   * `MAX_SCANNED_LOG_LINES` lines; `linesCapped` says it stopped there.
   */
  searchLogLines(
    search: LogSearch,
    page: { limit: number; offset: number },
  ): { lines: LogLine[]; requestsInWindow: number; linesCapped: boolean } {
    this.flush();
    const { sql, params } = filterSql({
      from: search.from,
      to: search.to,
      endpoints: search.endpoint ? [search.endpoint] : undefined,
      services: search.service ? [search.service] : undefined,
    });
    const requestsInWindow = Number(
      this.#database
        .prepare(`SELECT COUNT(*) AS n FROM traces WHERE ${sql}`)
        .get(...params)?.n ?? 0,
    );
    const clauses = [
      `json_extract(event.value, '$.name') = '${SPAN.logEvent}'`,
    ];
    const filters: unknown[] = [];
    if (search.level) {
      clauses.push(`${LOG_LEVEL_SQL} = ?`);
      filters.push(search.level);
    }
    const needle = search.query?.toLowerCase();
    const rows = this.#database
      .prepare(
        `WITH newest AS (
           SELECT trace_id, endpoint, spans FROM traces WHERE ${sql}
           ORDER BY start_ms DESC LIMIT ?)
         SELECT newest.trace_id, newest.endpoint,
           json_extract(span.value, '$.name') AS span_name,
           json_extract(event.value, '$.timeMs') AS time_ms,
           ${LOG_LEVEL_SQL} AS level, ${LOG_MESSAGE_SQL} AS message,
           span.key AS span_index, event.key AS event_index
         FROM newest, json_each(newest.spans) AS span,
           json_each(span.value, '$.events') AS event
         WHERE ${clauses.join(" AND ")}
         ORDER BY time_ms DESC, newest.trace_id ASC, span_index ASC, event_index ASC
         LIMIT ? OFFSET ?`,
      )
      .all(
        ...params,
        MAX_SCANNED_REQUESTS,
        ...filters,
        needle === undefined ? page.limit : MAX_SCANNED_LOG_LINES,
        needle === undefined ? page.offset : 0,
      );
    const lines = rows
      .map((row) => ({
        timeMs: Number(row.time_ms),
        level: String(row.level) as LogLevel,
        message: String(row.message),
        traceId: String(row.trace_id),
        endpoint: String(row.endpoint),
        span: String(row.span_name),
        spanIndex: Number(row.span_index),
        eventIndex: Number(row.event_index),
      }))
      .filter(
        (line) =>
          needle === undefined || line.message.toLowerCase().includes(needle),
      );
    return {
      requestsInWindow,
      lines:
        needle === undefined
          ? lines
          : lines.slice(page.offset, page.offset + page.limit),
      linesCapped:
        needle !== undefined && rows.length === MAX_SCANNED_LOG_LINES,
    };
  }

  slowestEndpoints(query: HistoryQuery, limit: number): EndpointStats[] {
    this.flush();
    const { sql, params } = filterSql(query, undefined, this.#instanceSql);
    return this.#database
      .prepare(
        `SELECT endpoint, COUNT(*) AS n,
           SUM(CASE WHEN ${OUTCOME_CASE} = 'server' THEN 1 ELSE 0 END) AS errors,
           AVG(duration_ms) AS avg_ms, MAX(duration_ms) AS max_ms
         FROM traces WHERE ${sql} AND duration_ms IS NOT NULL
         GROUP BY endpoint ORDER BY avg_ms DESC, n DESC LIMIT ?`,
      )
      .all(...params, limit)
      .map((row) => ({
        endpoint: String(row.endpoint),
        requests: Number(row.n),
        serverErrors: Number(row.errors),
        avgMs: Number(row.avg_ms),
        maxMs: Number(row.max_ms),
      }));
  }

  /**
   * This instance's own finished requests with their spans, oldest first,
   * after a cursor, for a peer to copy (`/api/history/sync`). Only those that
   * finished before `before`, so a request still being written is not passed.
   */
  syncTraces(
    after: { ms: number; id: string },
    limit: number,
    before: number,
  ): TraceSummary[] {
    this.flush();
    return this.#database
      .prepare(
        `SELECT ${BASE_COLUMNS}, spans FROM traces
         WHERE instance IS NULL AND ${FINISHED_SQL} <= ?
           AND (${FINISHED_SQL} > ? OR (${FINISHED_SQL} = ? AND trace_id > ?))
         ORDER BY ${FINISHED_SQL}, trace_id LIMIT ?`,
      )
      .all(before, after.ms, after.ms, after.id, limit)
      .map((row) => {
        const { endpoint: _endpoint, ...trace } = toHistoryTrace(row);
        return { ...trace, spans: JSON.parse(String(row.spans)) };
      });
  }

  /** How far the copy of `peer`'s history has got; undefined before the first. */
  peerCursor(peer: string): { ms: number; id: string } | undefined {
    const row = this.#database
      .prepare("SELECT after_ms, after_id FROM peer_cursors WHERE name = ?")
      .get(peer);
    return row
      ? { ms: Number(row.after_ms), id: String(row.after_id) }
      : undefined;
  }

  /**
   * Store requests copied from `peer`, tagged with it, and move its cursor,
   * in one transaction. A request already held (one trace that crossed
   * instances) keeps the copy it has.
   */
  copyTraces(
    peer: string,
    traces: readonly TraceSummary[],
    cursor: { ms: number; id: string },
  ): void {
    this.flush();
    this.#database.exec("BEGIN");
    try {
      const insert = this.#database.prepare(
        `INSERT OR IGNORE INTO traces (trace_id, name, endpoint, method, route, path,
          http_status, generation, start_ms, end_ms, duration_ms, status, truncated, spans,
          service, action, message, instance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // An older peer still lists what this one does not.
      for (const trace of traces.filter(isListedRequest))
        insert.run(...traceValues(trace), peer);
      this.#database
        .prepare(
          "INSERT OR REPLACE INTO peer_cursors (name, after_ms, after_id) VALUES (?, ?, ?)",
        )
        .run(peer, cursor.ms, cursor.id);
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  /** Write what is queued and release the database. */
  close(): void {
    if (this.#closed) return;
    this.flush();
    this.#closed = true;
    clearInterval(this.#pruneTimer);
    try {
      this.#database.close();
    } catch {
      // Already closed.
    }
  }
}
