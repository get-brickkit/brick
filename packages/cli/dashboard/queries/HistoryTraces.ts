/*
 * The stored requests that match a window and filters, a page at a time. One
 * entry holds every page loaded so far, so "Show more" appends to the list.
 */
import { Query } from "@effect/ui";
import { Effect, Option, Schema } from "effect";
import { HISTORY_PAGE_SIZE } from "../../src/dashboard-protocol";
import { ApiError, DashboardApi } from "../api";
import { HistoryArgs } from "../history";
import { HistoryTraces as HistoryTracesPage } from "../schema";

export class HistoryTraces extends Query.InfiniteService<HistoryTraces>()(
  "dashboard/HistoryTraces",
  {
    args: HistoryArgs,
    page: HistoryTracesPage,
    items: (page) => page.traces,
    key: (row) => row.traceId,
    error: ApiError,
    cursor: Schema.Number,
    // The offset of the next page; the list ends when it passes the total.
    next: (last, all) =>
      all.length * HISTORY_PAGE_SIZE < last.total && last.traces.length > 0
        ? Option.some(all.length * HISTORY_PAGE_SIZE)
        : Option.none(),
    staleTime: "10 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ params }, cursor) => {
        const query = new URLSearchParams(params);
        query.set("limit", String(HISTORY_PAGE_SIZE));
        query.set("offset", String(Option.getOrElse(cursor, () => 0)));
        return api.history("traces", query);
      };
    }),
  );
}
