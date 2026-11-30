/*
 * The app's schedules, read from its schedule table through the dashboard.
 * Watched, the list refetches every three seconds, so "next run" and "running"
 * stay current; running one now invalidates it for an answer at once.
 */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ApiError, DashboardApi } from "../api";
import { ScheduleState, SchedulesTag } from "../schedules";

/** How often a watched list is read again. */
export const SCHEDULES_REFRESH = "3 seconds";

export class ListSchedules extends Query.Service<ListSchedules>()(
  "dashboard/ListSchedules",
  {
    success: Schema.Array(ScheduleState),
    error: ApiError,
    staleTime: SCHEDULES_REFRESH,
    refetchInterval: SCHEDULES_REFRESH,
    tags: [SchedulesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return () => api.schedules;
    }),
  );
}
