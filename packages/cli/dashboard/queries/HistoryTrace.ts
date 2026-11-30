/** One stored request with its spans. */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ApiError, DashboardApi } from "../api";
import { TraceSummaryCodec } from "../schema";

export class HistoryTrace extends Query.Service<HistoryTrace>()(
  "dashboard/HistoryTrace",
  {
    args: { traceId: Schema.String },
    success: TraceSummaryCodec,
    error: ApiError,
    // A stored request does not change.
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ traceId }) => api.historyTrace(traceId);
    }),
  );
}
