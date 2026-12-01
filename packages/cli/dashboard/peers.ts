/*
 * One view over several instances of the app (`dashboard.peers`): the page asks
 * each instance's history the same question and merges the answers here. Pure
 * functions over what each instance said; `api.ts` does the asking.
 */
import type {
  FacetValue,
  HistoryFacets,
  HistoryResponses,
  HistorySummary,
  VolumeBucket,
} from "../src/dashboard-protocol";
import { historyUrl, instanceUrl } from "../src/dashboard-protocol";
import { compareRows, MAX_FACET_VALUES } from "../src/dashboard-query";

/**
 * Where the CSV export of a query is: the chosen peer's own when the filter
 * picks exactly one, this instance's otherwise (its history has only its rows).
 */
export function exportUrl(
  params: URLSearchParams,
  peers: readonly string[],
): string {
  const [only, ...rest] = params.getAll("instance");
  const peer =
    only !== undefined && rest.length === 0 && peers.includes(only)
      ? only
      : undefined;
  return instanceUrl(peer, historyUrl("export", params));
}

/** What one instance answered; `value` is absent when it could not be reached. */
export interface Answer<T> {
  readonly instance: string;
  readonly value?: T;
}

export type Answered<T> = Answer<T> & { readonly value: T };

const answered = <T>(answers: readonly Answer<T>[]): Answered<T>[] =>
  answers.filter((answer): answer is Answered<T> => answer.value !== undefined);

/** The instances that did not answer. */
export const downOf = (answers: readonly Answer<unknown>[]): string[] =>
  answers
    .filter((answer) => answer.value === undefined)
    .map((answer) => answer.instance);

/** The instances to ask: the chosen ones, or every one when none is chosen. */
export const chosen = (
  all: readonly string[],
  selected: readonly string[],
): string[] =>
  selected.length === 0
    ? [...all]
    : all.filter((name) => selected.includes(name));

/**
 * One page of the merged log. Each instance was asked for its first
 * `offset + limit` rows; the page is that stretch of all of them in order.
 * shortcut: a deep page asks each instance for every row before it; keep a
 * cursor per instance if people page far back.
 */
export function mergeTraces(
  answers: readonly Answer<HistoryResponses["traces"]>[],
  sort: "recent" | "slowest",
  offset: number,
  limit: number,
): HistoryResponses["traces"] {
  const ok = answered(answers);
  const down = downOf(answers);
  return {
    total: ok.reduce((sum, { value }) => sum + value.total, 0),
    traces: ok
      .flatMap(({ instance, value }) =>
        value.traces.map((row) => ({ ...row, instance })),
      )
      .sort(compareRows(sort))
      .slice(offset, offset + limit),
    ...(down.length > 0 ? { down } : {}),
  };
}

/**
 * Totals added up. The median and p95 of several instances cannot be had from
 * theirs: the median is weighted by each one's requests and the p95 is the
 * highest, so a slow instance is not hidden.
 * shortcut: approximate percentiles; serve a duration histogram if exact ones matter.
 */
export function mergeSummary(
  answers: readonly Answer<HistorySummary>[],
): HistorySummary {
  const ok = answered(answers).map((answer) => answer.value);
  const total = ok.reduce((sum, value) => sum + value.total, 0);
  return {
    total,
    clientErrors: ok.reduce((sum, value) => sum + value.clientErrors, 0),
    serverErrors: ok.reduce((sum, value) => sum + value.serverErrors, 0),
    medianMs:
      total === 0
        ? 0
        : ok.reduce((sum, value) => sum + value.medianMs * value.total, 0) /
          total,
    p95Ms: Math.max(0, ...ok.map((value) => value.p95Ms)),
  };
}

const sumValues = (lists: readonly (readonly FacetValue[])[]): FacetValue[] => {
  const counts = new Map<string, number>();
  for (const list of lists)
    for (const { value, count } of list)
      counts.set(value, (counts.get(value) ?? 0) + count);
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
    )
    .slice(0, MAX_FACET_VALUES);
};

/**
 * Each filter's counts added up over the chosen instances, and an `instance`
 * facet over every instance asked. An instance's count is its requests that
 * pass the other filters: the outcome facet counts each request once, so it is
 * the sum of the outcomes the filter lets through.
 */
export function mergeFacets(
  answers: readonly Answer<HistoryFacets>[],
  selected: readonly string[],
  outcomes: readonly string[],
): HistoryFacets {
  const ok = answered(answers);
  const inChoice = ok
    .filter(
      ({ instance }) => selected.length === 0 || selected.includes(instance),
    )
    .map((answer) => answer.value);
  return {
    outcome: sumValues(inChoice.map((facets) => facets.outcome)),
    method: sumValues(inChoice.map((facets) => facets.method)),
    service: sumValues(inChoice.map((facets) => facets.service)),
    endpoint: sumValues(inChoice.map((facets) => facets.endpoint)),
    instance: sumValues(
      ok.map(({ instance, value }) => [
        {
          value: instance,
          count: value.outcome
            .filter(
              (item) => outcomes.length === 0 || outcomes.includes(item.value),
            )
            .reduce((sum, item) => sum + item.count, 0),
        },
      ]),
    ),
  };
}

/** Requests per bucket added up; the buckets line up, as the window decides them. */
export function mergeVolume(
  answers: readonly Answer<VolumeBucket[]>[],
): VolumeBucket[] {
  const ok = answered(answers);
  const [first] = ok;
  if (!first) return [];
  return first.value.map((bucket, index) => {
    const at = ok.map(({ value }) => value[index]);
    const sum = (pick: "ok" | "client" | "server") =>
      at.reduce((total, other) => total + (other?.[pick] ?? 0), 0);
    return {
      start: bucket.start,
      ok: sum("ok"),
      client: sum("client"),
      server: sum("server"),
    };
  });
}
