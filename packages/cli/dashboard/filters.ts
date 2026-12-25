import { Schema } from "effect";
import type { HistoryTrace, VolumeBucket } from "../src/dashboard-protocol";
import { encodeHistoryQuery } from "../src/dashboard-query";

/** One line in the request log: a request without its spans. */
export type LogRow = HistoryTrace;

/** The log's filters, as the page holds them. */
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
export type LogFilters = typeof LogFiltersSchema.Type;

export const NO_FILTERS: LogFilters = {
  query: "",
  outcomes: [],
  methods: [],
  services: [],
  endpoints: [],
  instances: [],
  sort: "recent",
};

export function hasFilters(filters: LogFilters): boolean {
  return (
    filters.query.trim() !== "" ||
    filters.outcomes.length > 0 ||
    filters.methods.length > 0 ||
    filters.services.length > 0 ||
    filters.endpoints.length > 0 ||
    filters.instances.length > 0 ||
    filters.minMs !== undefined
  );
}

/** The query string the history API takes for a window and filters. */
export function historyParams(
  window: { from: number; to: number },
  filters: LogFilters,
): URLSearchParams {
  return encodeHistoryQuery({
    ...filters,
    ...window,
    query: filters.query.trim(),
  });
}

/** Volume folded into a few columns for a card's miniature chart, oldest first. */
export function sparkGroups(
  volume: VolumeBucket[] | undefined,
  groups = 8,
): { requests: number[]; errors: number[] } {
  const list = volume ?? [];
  const size = Math.ceil(list.length / groups) || 1;
  const fold = (pick: (bucket: VolumeBucket) => number) =>
    Array.from({ length: groups }, (_, group) =>
      list
        .slice(group * size, (group + 1) * size)
        .reduce((sum, bucket) => sum + pick(bucket), 0),
    );
  return {
    requests: fold((bucket) => bucket.ok + bucket.client + bucket.server),
    errors: fold((bucket) => bucket.client + bucket.server),
  };
}
