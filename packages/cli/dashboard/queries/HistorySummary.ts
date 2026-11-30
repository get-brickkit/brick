/** The totals, error counts and percentiles for a window and filters. */
import { Query } from "@effect/ui";
import { Effect } from "effect";
import { ApiError, DashboardApi } from "../api";
import { HistoryArgs } from "../history";
import { HistorySummaryCodec } from "../schema";

export class HistorySummary extends Query.Service<HistorySummary>()(
  "dashboard/HistorySummary",
  {
    args: HistoryArgs,
    success: HistorySummaryCodec,
    error: ApiError,
    staleTime: "10 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ params }) =>
        api.history("summary", new URLSearchParams(params));
    }),
  );
}
