/*
 * The runs of the app's workflow engine, and one run with what happened in it.
 * Watched, each refetches every three seconds, so a run that is going shows its
 * activities as they finish.
 */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ApiError, DashboardApi } from "../api";
import { WORKFLOW_STATUSES } from "../../src/dashboard-protocol";
import { RunDetail, RunPage, WorkflowsTag } from "../workflows";

export const WORKFLOWS_REFRESH = "3 seconds";

export class ListWorkflowRuns extends Query.Service<ListWorkflowRuns>()(
  "dashboard/ListWorkflowRuns",
  {
    // An empty `workflow` or `status` is no filter.
    args: {
      workflow: Schema.String,
      status: Schema.Literals(["", ...WORKFLOW_STATUSES]),
      /** Runs read: the page's size grows with "Show more". */
      limit: Schema.Number,
    },
    success: RunPage,
    error: ApiError,
    staleTime: WORKFLOWS_REFRESH,
    refetchInterval: WORKFLOWS_REFRESH,
    tags: [WorkflowsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ workflow, status, limit }) =>
        api.workflowRuns({
          ...(workflow ? { workflow } : {}),
          ...(status ? { status } : {}),
          limit,
        });
    }),
  );
}

export class GetWorkflowRun extends Query.Service<GetWorkflowRun>()(
  "dashboard/GetWorkflowRun",
  {
    args: { id: Schema.String },
    success: RunDetail,
    error: ApiError,
    staleTime: WORKFLOWS_REFRESH,
    refetchInterval: WORKFLOWS_REFRESH,
    tags: [WorkflowsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ id }) => api.workflowRun(id);
    }),
  );
}
