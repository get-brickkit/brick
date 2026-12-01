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
import { ListSchedules } from "../dashboard/queries/Schedules";
import { runNotice, ScheduleState } from "../dashboard/schedules";
import { initialState } from "../dashboard/state";
import {
  RunSchedule,
  SchedulesViewMessage,
  SchedulesViewNoDeps,
} from "../dashboard/views/schedules";

const schedule = {
  name: "backup",
  kind: "handler",
  cron: "0 3 * * *",
  enabled: true,
  nextRunAt: "2026-11-30T03:00:00.000Z",
  running: false,
  attempts: 0,
  lastSuccessAt: null,
  runs: [
    {
      slot: "2026-11-29T03:00:00.000Z",
      trigger: "schedule",
      attempt: 1,
      startedAt: "2026-11-29T03:00:01.000Z",
      finishedAt: "2026-11-29T03:00:02.000Z",
      outcome: "failed",
      error: "disk full",
    },
  ],
};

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

describe("runNotice", () => {
  it("says nothing when the schedule started", () => {
    expect(runNotice("backup", { started: true })).toBeNull();
  });

  it("says why when it did not start", () => {
    expect(runNotice("backup", { started: false })).toBe(
      "'backup' is running now, so it was not started again.",
    );
  });
});

describe("ScheduleState", () => {
  it("decodes what the server lists, a field left out included", () => {
    const decoded = Schema.decodeUnknownSync(ScheduleState)(schedule);
    expect(decoded.runs[0]?.error).toBe("disk full");
    expect(decoded.every).toBeUndefined();
  });

  it("refuses a schedule of another shape", () => {
    expect(() =>
      Schema.decodeUnknownSync(ScheduleState)({ ...schedule, running: "yes" }),
    ).toThrow();
  });
});

describe("ListSchedules", () => {
  const read = (api: Partial<DashboardApiShape>) =>
    ListSchedules.get({}).pipe(
      Effect.provide(
        Layer.mergeAll(ListSchedules.layer, Query.layer()).pipe(
          Layer.provide(fakeApi(api)),
        ),
      ),
    );

  it("lists what the dashboard answers", async () => {
    const list = await Effect.runPromise(
      read({
        schedules: Effect.succeed([
          Schema.decodeUnknownSync(ScheduleState)(schedule),
        ]),
      }),
    );
    expect(list.map((item) => item.name)).toEqual(["backup"]);
  });

  it("fails with the api's error", async () => {
    const error = await Effect.runPromise(
      read({
        schedules: Effect.fail(
          new ApiError({ url: "/api/schedules", message: "down" }),
        ),
      }).pipe(Effect.flip),
    );
    expect(error.message).toBe("down");
  });
});

describe("RunSchedule", () => {
  const run = (runSchedule: DashboardApiShape["runSchedule"]) =>
    Effect.gen(function* () {
      const start = yield* RunSchedule;
      return yield* start({ name: "backup" });
    }).pipe(
      Effect.provide(
        RunSchedule.layer.pipe(Layer.provide(fakeApi({ runSchedule }))),
      ),
      Effect.runPromise,
    );

  it("reports nothing when it started", async () => {
    expect(await run(() => Effect.succeed({ started: true }))).toEqual(
      SchedulesViewMessage.SucceededRunSchedule({ notice: null }),
    );
  });

  it("reports why it did not start", async () => {
    expect(await run(() => Effect.succeed({ started: false }))).toEqual(
      SchedulesViewMessage.SucceededRunSchedule({
        notice: "'backup' is running now, so it was not started again.",
      }),
    );
  });

  it("turns a refusal into a message instead of failing", async () => {
    expect(
      await run(() =>
        Effect.fail(
          new ApiError({
            url: "/api/schedules/backup",
            message: "No schedule named 'backup'",
          }),
        ),
      ),
    ).toEqual(
      SchedulesViewMessage.FailedRunSchedule({
        reason: "No schedule named 'backup'",
      }),
    );
  });
});

describe("DashboardApi over HTTP", () => {
  const over = (respond: (url: URL, method: string) => Response) =>
    DashboardApi.layerHttp.pipe(
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                respond(new URL(request.url), request.method),
              ),
            ),
          ).pipe(
            // The page's own address is relative to where it is served.
            HttpClient.mapRequest(
              HttpClientRequest.prependUrl("http://dashboard"),
            ),
          ),
        ),
      ),
    );

  const api = <A, E>(
    respond: (url: URL, method: string) => Response,
    use: (api: DashboardApiShape) => Effect.Effect<A, E>,
  ) =>
    DashboardApi.use(use).pipe(
      Effect.provide(over(respond)),
      Effect.runPromise,
    );

  it("decodes the schedule list", async () => {
    const list = await api(
      () => Response.json([schedule]),
      (api) => api.schedules,
    );
    expect(list[0]?.runs[0]?.outcome).toBe("failed");
  });

  it("rejects a list of the wrong shape as an ApiError", async () => {
    const error = await api(
      () => Response.json([{ name: "backup" }]),
      (api) => Effect.flip(api.schedules),
    );
    expect(error).toBeInstanceOf(ApiError);
  });

  it("posts to the schedule's own address and reads the answer", async () => {
    let seen = "";
    const result = await api(
      (url, method) => {
        seen = `${method} ${url.pathname}`;
        return Response.json({ started: false });
      },
      (api) => api.runSchedule("night run"),
    );
    expect(seen).toBe("POST /api/schedules/night%20run");
    expect(result).toEqual({ started: false });
  });

  it("keeps the server's reason when it refuses", async () => {
    const error = await api(
      () => new Response("No schedule named 'nope'", { status: 404 }),
      (api) => Effect.flip(api.runSchedule("nope")),
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("No schedule named 'nope'");
    expect(error.status).toBe(404);
  });
});

describe("SchedulesView", () => {
  it("says the load failed, not that it is still loading, when the first load fails", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* HtmlScene.make(SchedulesViewNoDeps, {});
          scene.expect(Locator.text("Loading schedules")).toExist();
          scene.loadFailed(
            "schedules",
            new ApiError({ url: "/api/schedules", message: "down" }),
          );
          scene.expect(Locator.text("down")).toExist();
          scene.expect(Locator.text("Loading schedules")).toBeAbsent();
        }),
      ),
    ));

  const withEvents = (dispatch: boolean) => ({
    ...initialState,
    architecture: {
      generation: 1,
      schema: {
        version: "1.0.0",
        services: [],
        events: { listeners: [], dispatch, recorders: [] },
      },
    },
  });
  const listed = [Schema.decodeUnknownSync(ScheduleState)(schedule)];

  it("offers Run now in a process that dispatches", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* HtmlScene.make(SchedulesViewNoDeps, {});
          scene.shared(DashboardProvider, withEvents(true));
          scene.loaded("schedules", listed);
          scene.expect(Locator.text("Run now")).toExist();
          scene.expect(Locator.text("another process runs")).toBeAbsent();
        }),
      ),
    ));

  it("says another process runs them, and offers no Run now, in a process that only records events", () =>
    Effect.runSync(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* HtmlScene.make(SchedulesViewNoDeps, {});
          scene.shared(DashboardProvider, withEvents(false));
          scene.loaded("schedules", listed);
          scene.expect(Locator.text("another process runs")).toExist();
          scene.expect(Locator.text("Run now")).toBeAbsent();
        }),
      ),
    ));
});
