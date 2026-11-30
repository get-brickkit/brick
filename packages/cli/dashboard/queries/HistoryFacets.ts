/** The counts beside each filter value, for a window and filters. */
import { Query } from "@effect/ui";
import { Effect } from "effect";
import { ApiError, DashboardApi } from "../api";
import { HistoryArgs } from "../history";
import { HistoryFacetsCodec } from "../schema";

export class HistoryFacets extends Query.Service<HistoryFacets>()(
  "dashboard/HistoryFacets",
  {
    args: HistoryArgs,
    success: HistoryFacetsCodec,
    error: ApiError,
    staleTime: "10 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ params }) => api.history("facets", new URLSearchParams(params));
    }),
  );
}
