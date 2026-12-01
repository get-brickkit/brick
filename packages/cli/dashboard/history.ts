/*
 * The request log's time and the rules around fetching it. The data itself
 * comes from the queries in `queries/History*.ts`; the view that drives them is
 * `components/request-log.ts`.
 */
import { Schema } from "effect";
import { historyParams, type LogFilters } from "./filters";
import type { TraceSummary } from "../src/dashboard-protocol";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const RANGES = [
  { value: "1h", label: "1H", ms: HOUR, text: "hour" },
  { value: "24h", label: "24H", ms: DAY, text: "24 hours" },
  { value: "7d", label: "7D", ms: 7 * DAY, text: "7 days" },
  { value: "30d", label: "30D", ms: 30 * DAY, text: "30 days" },
  { value: "90d", label: "90D", ms: 90 * DAY, text: "90 days" },
] as const;

export type RangeValue = (typeof RANGES)[number]["value"];

/** The ranges the kept history reaches back far enough to fill. */
export const rangesWithin = (historyDays: number) =>
  RANGES.filter((item) => item.ms <= historyDays * DAY + 1);

export const rangeMs = (range: RangeValue): number =>
  (RANGES.find((item) => item.value === range) ?? RANGES[2]).ms;

/** The requests of this run, or one of the stored ranges. */
export type RangeChoice = "live" | RangeValue;
export const RANGE_CHOICES: readonly RangeChoice[] = [
  "live",
  ...RANGES.map((range) => range.value),
];
export const RangeChoiceSchema = Schema.Literals(RANGE_CHOICES);

export const RANGE_STORAGE_KEY = "brick-dashboard-requests-range";

export interface Window {
  from: number;
  to: number;
}

export const WindowSchema = Schema.Struct({
  from: Schema.Number,
  to: Schema.Number,
});

/**
 * A choice kept across visits, limited to the values the view offers.
 * localStorage can refuse (a private window, blocked site data), so a miss is
 * the fallback.
 */
export function storedChoice<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  try {
    const value = localStorage.getItem(key);
    return allowed.includes(value as T) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Keep a choice for the next visit; a refusal just means it is not kept. */
export function storeChoice(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not kept.
  }
}

/** `LogFilters` as a Schema, for a component's props and Model. */
export const LogFiltersSchema = Schema.Struct({
  query: Schema.String,
  outcomes: Schema.mutable(
    Schema.Array(Schema.Literals(["ok", "client", "server"])),
  ),
  methods: Schema.mutable(Schema.Array(Schema.String)),
  services: Schema.mutable(Schema.Array(Schema.String)),
  endpoints: Schema.mutable(Schema.Array(Schema.String)),
  instances: Schema.mutable(Schema.Array(Schema.String)),
  sort: Schema.Literals(["recent", "slowest"]),
  minMs: Schema.optionalKey(Schema.Number),
});

/**
 * The window to ask history for: a fixed one, or one that ends at `anchor`
 * (the moment the list last moved to the present) and reaches back `spanMs`.
 */
export const windowOf = (
  spanMs: number,
  fixed: Window | null,
  anchor: number,
): Window => fixed ?? { from: anchor - spanMs, to: anchor };

/**
 * What a history query is keyed by: the query string (window and filters) and
 * a revision. A new revision asks again for the same window, which is how the
 * list catches up with the app and how Refresh works.
 */
export const HistoryArgs = Schema.Struct({
  params: Schema.String,
  rev: Schema.Number,
});
export type HistoryArgs = typeof HistoryArgs.Type;

export const historyArgs = (
  window: Window,
  filters: LogFilters,
  rev: number,
): HistoryArgs => ({ params: historyParams(window, filters).toString(), rev });

/** How long after the app finishes something new the stored list asks again. */
export const CATCH_UP_MS = 1500;

/**
 * Changes when the app finishes a request or starts a new one, which is when
 * stored history may have something new.
 */
export const activityOf = (
  traces: ReadonlyArray<Pick<TraceSummary, "traceId" | "status">>,
): string => `${traces.length}:${traces[0]?.traceId}:${traces[0]?.status}`;
