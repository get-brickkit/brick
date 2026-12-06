import { describe, expect, it } from "bun:test";
import { Query } from "@effect/ui";
import { HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  ApiError,
  DashboardApi,
  type DashboardApiShape,
} from "../dashboard/api";
import { DashboardProvider } from "../dashboard/dashboard-provider";
import {
  GetWorkflowRun,
  ListWorkflowRuns,
} from "../dashboard/queries/Workflows";
import { initialState } from "../dashboard/state";
import { WorkflowsViewNoDeps } from "../dashboard/views/workflows";
import { RunDetail, RunPage } from "../dashboard/workflows";

const STARTED = Date.UTC(2026, 11, 7, 10, 0, 0);

const page = Schema.decodeUnknownSync(RunPage)({
  runs: [
    {
      id: "run_ok",
      workflow: "Order",
      status: "completed",
      startedAt: STARTED,
      completedAt: STARTED + 900,
    },
    {
      id: "run_bad",
      workflow: "Order",
      status: "failed",
      startedAt: STARTED - 60_000,
      completedAt: STARTED - 59_000,
      error: { name: "Error", message: "out of stock" },
    },
    {
      id: "run_live",
      workflow: "Refund",
      status: "running",
      startedAt: STARTED + 1000,
    },
  ],
  workflows: ["Order", "Refund"],
  cursor: "50",
});

const detail = Schema.decodeUnknownSync(RunDetail)({
  id: "run_bad",
  workflow: "Order",
  status: "failed",
  startedAt: STARTED,
  completedAt: STARTED + 2000,
  payload: { id: "bad" },
  error: {
    name: "Error",
    message: "out of stock",
    stack: "Error: out of stock\n  at charge",
  },
  activities: [
    {
      name: "reserve",
      attempt: 1,
      status: "completed",
      result: "reserved bad",
      startedAt: STARTED,
      completedAt: STARTED + 100,
    },
    {
      name: "charge",
      attempt: 1,
      status: "failed",
      error: { name: "Error", message: "card declined" },
      startedAt: STARTED + 100,
      completedAt: STARTED + 200,
    },
    {
      name: "charge",
      attempt: 2,
      status: "completed",
      result: null,
      startedAt: STARTED + 200,
      completedAt: STARTED + 300,
    },
  ],
  deferreds: [{ name: "approval", status: "completed", result: "approved" }],
  clocks: [{ name: "cooldown", wakeAt: STARTED + 600_000 }],
});

/** A DashboardApi that answers only what a test names; asking for anything else is a defect. */
const fakeApi = (answers: Partial<DashboardApiShape>) =>
  Layer.succeed(
    DashboardApi,
    new Proxy(answers as DashboardApiShape, {
      get: (target, name) =>
        name in target
          ? target[name as keyof DashboardApiShape]
          : Effect.die(`The test did not expect DashboardApi.${String(name)}`),
    }),
  );

describe("the workflow run schemas", () => {
  it("decode what the server answers, a field left out included", () => {
    expect(page.runs[2]?.completedAt).toBeUndefined();
    expect(detail.activities[2]?.result).toBeNull();
    expect(detail.activities[1]?.result).toBeUndefined();
  });

  it("refuse a run of another shape, or in a state the engine does not have", () => {
    expect(() =>
      Schema.decodeUnknownSync(RunPage)({
        ...page,
        runs: [{ ...page.runs[0], status: "cancelled" }],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(RunDetail)({ ...detail, activities: "none" }),
    ).toThrow();
  });
});

describe("ListWorkflowRuns and GetWorkflowRun", () => {
  const read = <A, E>(
    api: Partial<DashboardApiShape>,
    use: Effect.Effect<
      A,
      E,
      ListWorkflowRuns | GetWorkflowRun | Query.QueryClient
    >,
  ) =>
    use.pipe(
      Effect.provide(
        Layer.mergeAll(
          ListWorkflowRuns.layer,
          GetWorkflowRun.layer,
          Query.layer(),
        ).pipe(Layer.provide(fakeApi(api))),
      ),
    );

  it("asks for the filters the page picked, and leaves out those it did not", async () => {
    const asked: object[] = [];
    const found = await Effect.runPromise(
      read(
        {
          workflowRuns: (options) => {
            asked.push(options);
            return Effect.succeed(page);
          },
        },
        Effect.gen(function* () {
          yield* ListWorkflowRuns.get({ workflow: "", status: "", limit: 50 });
          return yield* ListWorkflowRuns.get({
            workflow: "Order",
            status: "failed",
            limit: 100,
          });
        }),
      ),
    );
    expect(found.runs).toHaveLength(3);
    expect(asked).toEqual([
      { limit: 50 },
      { workflow: "Order", status: "failed", limit: 100 },
    ]);
  });

  it("fails with the api's reason", async () => {
    const error = await Effect.runPromise(
      read(
        {
          workflowRun: () =>
            Effect.fail(
              new ApiError({
                url: "/api/workflows/runs/x",
                status: 404,
                message: "No workflow run 'x'",
              }),
            ),
        },
        GetWorkflowRun.get({ id: "x" }).pipe(Effect.flip),
      ),
    );
    expect(error.message).toBe("No workflow run 'x'");
  });
});

describe("DashboardApi over HTTP, for workflow runs", () => {
  const api = <A, E>(
    respond: (url: URL) => Response,
    use: (api: DashboardApiShape) => Effect.Effect<A, E>,
  ) =>
    DashboardApi.use(use).pipe(
      Effect.provide(
        DashboardApi.layerHttp.pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    respond(new URL(request.url)),
                  ),
                ),
              ).pipe(
                HttpClient.mapRequest(
                  HttpClientRequest.prependUrl("http://dashboard"),
                ),
              ),
            ),
          ),
        ),
      ),
      Effect.runPromise,
    );

  it("lists the runs a filter picks, and decodes them", async () => {
    let seen = "";
    const listed = await api(
      (url) => {
        seen = url.pathname + url.search;
        return Response.json(page);
      },
      (api) =>
        api.workflowRuns({ workflow: "Order", status: "failed", limit: 50 }),
    );
    expect(seen).toBe(
      "/api/workflows/runs?workflow=Order&status=failed&limit=50",
    );
    expect(listed.runs.map((run) => run.id)).toEqual([
      "run_ok",
      "run_bad",
      "run_live",
    ]);
  });

  it("reads one run at its own address", async () => {
    let seen = "";
    const run = await api(
      (url) => {
        seen = url.pathname;
        return Response.json(detail);
      },
      (api) => api.workflowRun("run bad"),
    );
    expect(seen).toBe("/api/workflows/runs/run%20bad");
    expect(run.activities).toHaveLength(3);
  });

  it("keeps the server's reason when it refuses, and says when the answer is of another shape", async () => {
    const missing = await api(
      () => new Response("No workflow run 'nope'", { status: 404 }),
      (api) => Effect.flip(api.workflowRun("nope")),
    );
    expect(missing).toBeInstanceOf(ApiError);
    expect(missing.message).toBe("No workflow run 'nope'");
    expect(missing.status).toBe(404);

    const wrong = await api(
      () => Response.json({ runs: "none" }),
      (api) => Effect.flip(api.workflowRuns({})),
    );
    expect(wrong).toBeInstanceOf(ApiError);
  });
});

describe("WorkflowsView", () => {
  const served = {
    ...initialState,
    inspector: true,
    inspectorSeen: true,
  };

  const mount = (props: { runId?: string }, state = served) =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(WorkflowsViewNoDeps, {
        served: state.inspectorSeen,
        ...props,
      });
      scene.shared(DashboardProvider, state);
      return scene;
    });

  it("says which apps have runs to show, when the app never served any", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* mount(
            {},
            { ...initialState, inspector: false, inspectorSeen: false },
          );
          scene.expect(Locator.text("No workflow runs to show")).toExist();
          scene
            .expect(
              Locator.text("an @brickkit/effect app with a workflowEngine", {
                exact: false,
              }),
            )
            .toExist();
        }),
      ),
    ));

  it("lists the runs, each linked to its own page, with its status", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* mount({});
          scene.expect(Locator.text("Loading runs")).toExist();
          scene.loaded("runs", page);
          for (const text of [
            "run_ok",
            "run_bad",
            "run_live",
            "completed",
            "failed",
            "running",
            "Refund",
          ])
            scene.expect(Locator.text(text)).toExist();
          scene.expect(Locator.text("Show more")).toExist();
          scene.expect(Locator.text("Loading runs")).toBeAbsent();
        }),
      ),
    ));

  it("says there are no runs, and no run that matches", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* mount({});
          scene.loaded("runs", {
            ...page,
            runs: [],
            workflows: [],
            cursor: null,
          });
          scene
            .expect(Locator.text("This app has no workflow runs yet"))
            .toExist();
          scene.expect(Locator.text("Show more")).toBeAbsent();
        }),
      ),
    ));

  it("says the load failed, not that it is still loading, when the first load fails", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* mount({});
          scene.loadFailed(
            "runs",
            new ApiError({ url: "/api/workflows/runs", message: "down" }),
          );
          scene.expect(Locator.text("down")).toExist();
          scene.expect(Locator.text("Runs did not load")).toExist();
          scene.expect(Locator.text("Loading runs")).toBeAbsent();
        }),
      ),
    ));

  it("says the app is restarting while it does not serve its runs, and keeps the list it has", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* mount({}, { ...served, inspector: false });
          scene.loaded("runs", page);
          scene
            .expect(Locator.text("The app is restarting", { exact: false }))
            .toExist();
          scene.expect(Locator.text("run_ok")).toExist();
        }),
      ),
    ));

  it("shows a run with its payload, error, attempts, deferreds and clocks", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* mount({ runId: "run_bad" });
          scene.expect(Locator.text("Loading run")).toExist();
          scene.loaded("run", detail);
          for (const text of [
            "Payload",
            "Error",
            "charge (attempt 2)",
            "reserve",
            "card declined",
            "Stack trace",
            "approval",
            "cooldown",
            "All runs",
          ])
            scene.expect(Locator.text(text, { exact: false })).toExist();
          scene.expect(Locator.text("Loading run")).toBeAbsent();
        }),
      ),
    ));

  it("shows why a run did not load", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* mount({ runId: "gone" });
          scene.loadFailed(
            "run",
            new ApiError({
              url: "/api/workflows/runs/gone",
              status: 404,
              message: "No workflow run 'gone'",
            }),
          );
          scene.expect(Locator.text("No workflow run 'gone'")).toExist();
          scene.expect(Locator.text("Loading run")).toBeAbsent();
        }),
      ),
    ));
});
