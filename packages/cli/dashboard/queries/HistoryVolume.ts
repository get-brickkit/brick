/** Requests over time, in buckets, for a window and filters. */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ApiError, DashboardApi } from "../api";
import { HistoryArgs } from "../history";
import { VolumeBucketCodec } from "../schema";

export class HistoryVolume extends Query.Service<HistoryVolume>()(
  "dashboard/HistoryVolume",
  {
    args: HistoryArgs,
    success: Schema.Array(VolumeBucketCodec),
    error: ApiError,
    staleTime: "10 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ params }) => api.history("volume", new URLSearchParams(params));
    }),
  );
}
