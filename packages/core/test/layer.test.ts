// Brick as a layer of an Effect app that has routes, services and a database of its own.
import { describe, expect, it, onTestFinished } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Scope,
} from "effect";
import {
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
} from "effect/http-api";
import * as Brick from "../src";
import { Execution, RecordingHooks } from "../src/host";
import { waitFor } from "./events-helpers";
import { schedule, scheduleTable } from "../../schedules/src";
import { recordSpans } from "./record-spans";

type Fetch = (request: Request) => Promise<Response>;

const post = (path: string, body: unknown, headers: HeadersInit = {}) =>
  new Request(`http://host${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const get = (path: string, init?: RequestInit) =>
  new Request(`http://host${path}`, init);

class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string) => Effect.Effect<void> }
>()("host/Mailer") {}

/** The host: a `Mailer`, an in-memory database and an `HttpApi`, with a Brick service beside them. */
function makeHost() {
  const seen = { mailers: 0, sent: [] as string[] };
  const MailerLive = Layer.effect(Mailer)(
    Effect.sync(() => {
      seen.mailers++;
      return { send: (to) => Effect.sync(() => void seen.sent.push(to)) };
    }),
  );
  const orders = sqliteTable("orders", {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
  });
  const database = Brick.Database("shop", {
    sqlite: ":memory:",
    tables: { orders, outbox: Brick.outboxTable("sqlite") },
  });

  class HostApi extends HttpApi.make("host").add(
    HttpApiGroup.make("legacy").add(
      HttpApiEndpoint.get("count", "/legacy/count", {
        success: Schema.Struct({ orders: Schema.Number }),
      }),
    ),
  ) {}
  const HostApiLive = HttpApiBuilder.layer(HostApi).pipe(
    Layer.provide(
      HttpApiBuilder.group(HostApi, "legacy", (handlers) =>
        Effect.gen(function* () {
          const db = yield* database.Database;
          return handlers.handle("count", () =>
            Effect.map(Effect.orDie(db.select().from(orders)), (rows) => ({
              orders: rows.length,
            })),
          );
        }),
      ),
    ),
  );

  const shop = Brick.Service("shop", {
    database,
    uses: [Mailer],
    events: { ordered: Schema.Struct({ email: Schema.String }) },
  });
  shop.action({
    name: "order",
    input: Schema.Struct({ id: Schema.String, email: Schema.String }),
    output: Schema.Struct({ id: Schema.String }),
    execute: ({ input, ctx }) =>
      Brick.runInTransaction(ctx.db, (tx) =>
        Effect.gen(function* () {
          yield* tx.insert(orders).values(input);
          yield* Brick.emitEvent(shop.events.ordered, { email: input.email });
          return { id: input.id };
        }),
      ),
  });
  shop.listener({
    name: "thank",
    on: shop.events.ordered,
    run: function* ({ payload }) {
      yield* (yield* Mailer).send(payload.email);
    },
  });

  const AppLive = Layer.mergeAll(
    HostApiLive,
    Brick.layer(
      Brick.App({
        services: [shop],
        requestLogging: false,
        events: { dispatch: { intervalMs: 20 } },
      }),
    ),
  ).pipe(
    Layer.provideMerge(
      Layer.effectDiscard(Effect.orDie(Brick.syncSchema(database))).pipe(
        Layer.provideMerge(database.layer),
      ),
    ),
    Layer.provideMerge(MailerLive),
    Layer.provide(HttpServer.layerServices),
  );
  return { seen, shop, AppLive };
}

async function useTheApp(
  fetch: Fetch,
  { seen }: Pick<ReturnType<typeof makeHost>, "seen">,
) {
  const ordered = await fetch(
    post("/api/shop/order", { id: "1", email: "a@b.c" }),
  );
  expect([ordered.status, await ordered.json()]).toEqual([200, { id: "1" }]);
  expect(ordered.headers.get("x-trace-id")).toStartWith("tr_");
  const count = await fetch(get("/legacy/count"));
  expect([count.status, await count.json()]).toEqual([200, { orders: 1 }]);

  await waitFor(() => seen.sent.length > 0);
  expect(seen).toEqual({ mailers: 1, sent: ["a@b.c"] });
}

/** The routes of a Brick layer and of `routes`, over HTTP. */
const serve = <E>(
  layer: Layer.Layer<Brick.RunningApp, E, HttpRouter.HttpRouter>,
  routes: Layer.Layer<never, never, HttpRouter.HttpRouter> = Layer.empty,
) =>
  HttpRouter.toWebHandler(Layer.merge(layer, routes), { disableLogger: true });

const quiet = { requestLogging: false, docs: false } as const;

describe("layer", () => {
  it("joins the router, the services and the database of a host", async () => {
    const host = makeHost();
    const { handler, dispose } = HttpRouter.toWebHandler(host.AppLive, {
      disableLogger: true,
    });
    await useTheApp(handler, host);
    await dispose();
  });

  it("is the Effect that toHttpEffect gives a platform", async () => {
    const host = makeHost();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const answer = yield* HttpRouter.toHttpEffect(host.AppLive);
          yield* Effect.promise(() =>
            useTheApp(
              (request) =>
                Effect.runPromise(
                  answer.pipe(
                    Effect.map((response) =>
                      HttpServerResponse.toWeb(response),
                    ),
                    Effect.provideService(
                      HttpServerRequest.HttpServerRequest,
                      HttpServerRequest.fromWeb(request),
                    ),
                    Effect.scoped,
                    Effect.orDie,
                  ),
                ),
              host,
            ),
          );
        }),
      ),
    );
  });

  it("answers its own paths as Brick.App() does, and leaves the others to the host", async () => {
    const { shop } = makeHost();
    const alone = Brick.App({
      services: [shop],
      layer: Layer.succeed(Mailer)({ send: () => Effect.void }),
      requestLogging: false,
    });
    const { handler, dispose } = serve(
      Brick.layer(Brick.App({ services: [shop], requestLogging: false })).pipe(
        Layer.provide(Layer.succeed(Mailer)({ send: () => Effect.void })),
      ),
      Layer.mergeAll(
        HttpRouter.add("GET", "/hello", HttpServerResponse.text("host")),
        HttpRouter.add("GET", "/api/own", HttpServerResponse.text("host")),
      ),
    );
    const ids = { "x-trace-id": "t", "x-request-id": "r" };
    const same = [
      post("/api/shop/order", {}, ids),
      post("/api/shop/order", { id: 1 }, ids),
      get("/api/nope", { headers: ids }),
      get("/api/shop/order", { headers: ids }),
      get("/openapi.json", { headers: ids }),
      get("/docs", { headers: ids }),
      get("/_brick/services", { headers: ids }),
      new Request("http://host/_health", { method: "HEAD", headers: ids }),
    ];
    for (const request of same) {
      const [ours, theirs] = [
        await handler(request.clone()),
        await alone.fetch(request),
      ];
      expect([request.url, ours.status, await ours.text()]).toEqual([
        request.url,
        theirs.status,
        await theirs.text(),
      ]);
      expect(Object.fromEntries(ours.headers)).toEqual(
        Object.fromEntries(theirs.headers),
      );
    }
    expect((await (await handler(get("/_health"))).json()).status).toBe("ok");
    expect(await (await handler(get("/hello"))).text()).toBe("host");
    expect(await (await handler(get("/api/own"))).text()).toBe("host");
    // The empty 404 of the host's router, not Brick's problem JSON.
    const missing = await handler(get("/nope"));
    expect([missing.status, await missing.text()]).toEqual([404, ""]);
    await dispose();
    await alone.stop();
  });

  it("mounts endpoints outside the prefix, preflights and the app's hooks", async () => {
    const pages = Brick.Service("pages");
    pages.action({
      name: "read",
      method: "GET",
      execute: () => Effect.succeed("page"),
    });
    const { handler, dispose } = serve(
      Brick.layer(
        Brick.App({
          ...quiet,
          services: [pages],
          cors: "https://web.test",
          endpoints: [
            {
              method: "GET",
              path: "/files/:name",
              handler: ({ params }) => Effect.succeed({ name: params.name }),
            },
            {
              method: "GET",
              path: "/broken",
              handler: () => Effect.die(new Error("boom")),
            },
          ],
          onError: ({ error }) =>
            Effect.succeed(new Response(String(error), { status: 500 })),
          onResponse: ({ headers }) =>
            Effect.sync(() => headers.set("x-frame-options", "DENY")),
        }),
      ),
    );
    const origin = { origin: "https://web.test" };
    const file = await handler(get("/files/a", { headers: origin }));
    expect(await file.json()).toEqual({ name: "a" });
    expect(file.headers.get("access-control-allow-origin")).toBe(origin.origin);
    expect(file.headers.get("x-frame-options")).toBe("DENY");
    for (const path of ["/files/a", "/api/pages/read"]) {
      const preflight = await handler(
        new Request(`http://host${path}`, {
          method: "OPTIONS",
          headers: { ...origin, "access-control-request-method": "GET" },
        }),
      );
      expect([path, preflight.status]).toEqual([path, 204]);
    }
    const broken = await handler(get("/broken"));
    expect([broken.status, await broken.text()]).toEqual([500, "Error: boom"]);
    await dispose();
  });

  it("serves an endpoint added after the layer was built, wherever it lies", async () => {
    let app: Brick.App<never> | undefined;
    const { handler, dispose } = serve(
      Layer.effectDiscard(
        Effect.map(Brick.RunningApp, (running) => {
          app = running.app;
        }),
      ).pipe(
        Layer.provideMerge(
          Brick.layer(Brick.App({ ...quiet, cors: "https://web.test" })),
        ),
      ),
    );
    expect((await handler(get("/late"))).status).toBe(404);
    for (const method of ["GET", "POST"] as const)
      for (const path of ["/late", "/api/late"])
        app!.endpoint({ method, path, handler: () => Effect.succeed(method) });
    for (const path of ["/late", "/api/late"]) {
      const read = await handler(get(path));
      expect([path, read.status, await read.text()]).toEqual([
        path,
        200,
        "GET",
      ]);
      const written = await handler(post(path, {}));
      expect([path, written.status]).toEqual([path, 200]);
      const preflight = await handler(
        new Request(`http://host${path}`, {
          method: "OPTIONS",
          headers: {
            origin: "https://web.test",
            "access-control-request-method": "GET",
          },
        }),
      );
      expect([path, preflight.status]).toEqual([path, 204]);
    }
    await dispose();
  });

  it("takes no path of the host with the prefix /", async () => {
    const pages = Brick.Service("pages");
    pages.action({
      name: "read",
      method: "GET",
      execute: () => Effect.succeed("page"),
    });
    const { handler, dispose } = serve(
      Brick.layer(Brick.App({ ...quiet, services: [pages], prefix: "/" })),
      HttpRouter.add("GET", "/hello", HttpServerResponse.text("host")),
    );
    expect(await (await handler(get("/pages/read"))).text()).toBe("page");
    expect(await (await handler(get("/hello"))).text()).toBe("host");
    expect(await (await handler(get("/nope"))).text()).toBe("");
    await dispose();
  });

  it("serves no routes in the worker role", async () => {
    const pages = Brick.Service("pages");
    pages.action({
      name: "read",
      method: "GET",
      execute: () => Effect.succeed("page"),
    });
    const { handler, dispose } = serve(
      Brick.layer(Brick.App({ ...quiet, services: [pages], role: "worker" })),
    );
    expect((await handler(get("/api/pages/read"))).status).toBe(404);
    await dispose();
  });

  it("counts a rate limit per client address of the host's request", async () => {
    const pages = Brick.Service("pages", {
      storage: Brick.Storage({ driver: Brick.memory() }),
    });
    pages.action({
      name: "read",
      method: "GET",
      rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
      execute: () => Effect.succeed("page"),
    });
    const status = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const answer = yield* HttpRouter.toHttpEffect(
            Brick.layer(Brick.App({ ...quiet, services: [pages] })),
          );
          const from = (address: string) =>
            answer.pipe(
              Effect.map((response) => response.status),
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(get("/api/pages/read")).modify({
                  remoteAddress: Option.some(address),
                }),
              ),
            );
          return [
            yield* from("10.0.0.1"),
            yield* from("10.0.0.1"),
            yield* from("10.0.0.2"),
          ];
        }),
      ),
    );
    expect(status).toEqual([200, 429, 200]);
  });
});

/** A client that belongs to the event it was opened in: usable while that event's scope is open. */
class Connection extends Context.Service<
  Connection,
  { readonly event: string }
>()("host/Connection") {}

describe("the services of the host's fiber", () => {
  const log: string[] = [];
  const db = () => {
    const database = Brick.Database("main", {
      sqlite: ":memory:",
      tables: {
        outbox: Brick.outboxTable("sqlite"),
        schedules: scheduleTable("sqlite"),
      },
    });
    return {
      database,
      TablesLive: Layer.effectDiscard(
        Effect.orDie(Brick.syncSchema(database)),
      ).pipe(Layer.provideMerge(database.layer)),
    };
  };
  const use = (what: string) =>
    Effect.gen(function* () {
      const { event } = yield* Connection;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => void log.push(`${event}: closed after ${what}`)),
      );
      log.push(`${event}: ${what}`);
    });

  it.each([false, true])(
    "handles a request with the request's services, in its scope (telemetry %p)",
    async (telemetry) => {
      log.length = 0;
      if (telemetry) onTestFinished(recordSpans());
      const pages = Brick.Service("pages", { uses: [Connection] });
      pages.action({
        name: "read",
        method: "GET",
        execute: () =>
          Effect.as(
            use("read") as Effect.Effect<void, never, Connection>,
            "page",
          ),
      });
      pages.action({
        name: "stream",
        method: "GET",
        execute: () =>
          Effect.as(
            use("stream") as Effect.Effect<void, never, Connection>,
            new Response(
              new ReadableStream({
                async pull(controller) {
                  await Bun.sleep(5);
                  log.push("chunk");
                  controller.enqueue(new TextEncoder().encode("x"));
                  controller.close();
                },
              }),
            ),
          ),
      });
      let requests = 0;
      const PerRequest = HttpRouter.middleware(
        (answer) =>
          Effect.suspend(() =>
            Effect.provideService(answer, Connection, {
              event: `request ${++requests}`,
            }),
          ),
        { global: true },
      );
      const { handler, dispose } = serve(
        Brick.layer(Brick.App({ ...quiet, services: [pages] })).pipe(
          Layer.provide(Layer.succeed(Connection)({ event: "build" })),
        ),
        PerRequest,
      );
      await (await handler(get("/api/pages/read"))).text();
      await (await handler(get("/api/pages/stream"))).text();
      await waitFor(() => log.length === 5);
      expect(log).toEqual([
        "request 1: read",
        "request 1: closed after read",
        "request 2: stream",
        "chunk",
        "request 2: closed after stream",
      ]);
      await dispose();
    },
  );

  /** An app with a listener and a schedule that open something, delivered only by `drain`. */
  const makeWorker = () => {
    log.length = 0;
    const { database, TablesLive } = db();
    const jobs = Brick.Service("jobs", {
      database,
      uses: [Connection],
      events: { made: Schema.Struct({}) },
    });
    jobs.listener({
      name: "deliver",
      on: jobs.events.made,
      run: () => use("listener") as Effect.Effect<void, never, Connection>,
    });
    schedule(jobs, {
      name: "sweep",
      cron: "0 0 1 1 *",
      run: () => use("schedule") as Effect.Effect<void, never, Connection>,
    });
    return {
      jobs,
      live: Brick.layer(
        Brick.App({
          ...quiet,
          services: [jobs],
          events: { dispatch: { timer: false } },
        }),
      ).pipe(
        Layer.provide(Layer.succeed(Connection)({ event: "build" })),
        Layer.provide(TablesLive),
        Layer.provide(HttpRouter.layer),
      ),
    };
  };
  const sweep = Brick.Events.use((hub) =>
    Effect.andThen(hub.scheduler!.trigger("sweep"), hub.scheduler!.drain),
  );

  it("runs what a drain starts with the draining fiber's services, in its scope", async () => {
    const { jobs, live } = makeWorker();
    await Effect.runPromise(
      Effect.gen(function* () {
        const brick = yield* Brick.RunningApp;
        for (const event of ["event 1", "event 2"])
          yield* Effect.gen(function* () {
            yield* brick.run(Brick.emitEvent(jobs.events.made, {}));
            expect(yield* brick.drain).toBe(1);
            expect(yield* brick.run(sweep)).toBe(1);
            log.push(`${event}: ends`);
          }).pipe(Effect.scoped, Effect.provideService(Connection, { event }));
      }).pipe(Effect.provide(live)),
    );
    expect(log).toEqual(
      ["event 1", "event 2"].flatMap((event) => [
        `${event}: listener`,
        `${event}: schedule`,
        `${event}: ends`,
        `${event}: closed after schedule`,
        `${event}: closed after listener`,
      ]),
    );
  });

  it("gives a run a scope of its own when nothing else does, not that of the app", async () => {
    const { jobs, live } = makeWorker();
    await Effect.runPromise(
      Effect.gen(function* () {
        const { app } = yield* Brick.RunningApp;
        yield* Effect.promise(async () => {
          await app.runPromise(Brick.emitEvent(jobs.events.made, {}));
          await app.events!.drain();
          await app.runPromise(sweep);
        });
        log.push("app still running");
      }).pipe(Effect.provide(live)),
    );
    expect(log).toEqual([
      "build: listener",
      "build: closed after listener",
      "build: schedule",
      "build: closed after schedule",
      "app still running",
    ]);
  });

  it("does the same in an app of Brick.App()", async () => {
    const { jobs } = makeWorker();
    const app = Brick.App({
      ...quiet,
      services: [jobs],
      layer: Layer.merge(
        Layer.succeed(Connection)({ event: "app" }),
        Layer.effectDiscard(Brick.syncSchema(jobs.database!)).pipe(
          Layer.provide(jobs.database!.layer),
        ),
      ),
      events: { dispatch: { timer: false } },
    });
    await app.runPromise(Brick.emitEvent(jobs.events.made, {}));
    await app.events!.drain();
    expect(log).toEqual(["app: listener", "app: closed after listener"]);
    // A host without `layer()` names the services of its event itself.
    await app.runPromise(Brick.emitEvent(jobs.events.made, {}));
    await app.runPromise(
      Brick.Events.use((hub) => hub.drain).pipe(
        Effect.provideService(
          Execution,
          Context.make(Connection, {
            event: "event",
          }) as Context.Context<never>,
        ),
      ),
    );
    expect(log.slice(2)).toEqual([
      "event: listener",
      "event: closed after listener",
    ]);
    await app.stop();
  });
});

describe("the lifecycle of the layer", () => {
  const makeApp = (options: { fail?: boolean } = {}) => {
    const log: string[] = [];
    const database = Brick.Database("jobs", {
      sqlite: ":memory:",
      tables: { outbox: Brick.outboxTable("sqlite") },
    });
    const jobs = Brick.Service("jobs", {
      database,
      events: { made: Schema.Struct({ n: Schema.Number }) },
    });
    jobs.listener({
      name: "deliver",
      on: jobs.events.made,
      run: ({ payload }) =>
        Effect.sync(() => void log.push(`got ${payload.n}`)),
    });
    const plugin = Brick.Plugin({
      name: "lifecycle",
      app: (app) => {
        app.on("start", () =>
          options.fail
            ? Effect.die(new Error("no license"))
            : Effect.sync(() => void log.push("plugin started")),
        );
        app.on("stop", () =>
          Effect.sync(() => void log.push("plugin stopped")),
        );
      },
    });
    const TablesLive = Layer.effectDiscard(
      Effect.orDie(Brick.syncSchema(database)),
    ).pipe(Layer.provideMerge(database.layer));
    return {
      log,
      jobs,
      TablesLive,
      live: Brick.layer(
        Brick.App({
          ...quiet,
          services: [jobs],
          plugins: [plugin()],
          events: { dispatch: { intervalMs: 5 } },
        }),
      ),
    };
  };

  it("starts with the layer, and stops plugins and delivery with its scope", async () => {
    const { log, jobs, TablesLive, live } = makeApp();
    const scope = Scope.makeUnsafe();
    const built = await Effect.runPromise(
      Layer.buildWithScope(
        live.pipe(
          Layer.provide(HttpRouter.layer),
          Layer.provideMerge(TablesLive),
        ),
        scope,
      ),
    );
    const { app, run } = Context.get(built, Brick.RunningApp);
    await Effect.runPromise(run(Brick.emitEvent(jobs.events.made, { n: 1 })));
    await waitFor(() => log.includes("got 1"));
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(log).toEqual(["plugin started", "got 1", "plugin stopped"]);
    await expect(app.runPromise(Effect.void)).rejects.toThrow("has stopped");
  });

  it("fails the layer when the app does not start", async () => {
    const { TablesLive, live } = makeApp({ fail: true });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Layer.build(
          live.pipe(Layer.provide(HttpRouter.layer), Layer.provide(TablesLive)),
        ),
      ),
    );
    const error = Exit.isFailure(exit) && Cause.squash(exit.cause);
    expect(error).toBeInstanceOf(Cause.UnknownError);
    expect((error as Error).message).toContain("no license");
  });
});

describe("RecordingHooks", () => {
  /** An app whose hooks and transactions write to one log. `delivered` empties it. */
  const makeQueue = (hooks: (log: string[]) => RecordingHooks) => {
    const log: string[] = [];
    const rows = sqliteTable("rows", { id: text("id").primaryKey() });
    const database = Brick.Database("jobs", {
      sqlite: ":memory:",
      tables: { rows, outbox: Brick.outboxTable("sqlite") },
    });
    const jobs = Brick.Service("jobs", {
      database,
      events: { made: Schema.Struct({}), ignored: Schema.Struct({}) },
    });
    jobs.listener({ name: "l", on: jobs.events.made, run: () => Effect.void });
    const live = Brick.layer(
      Brick.App({
        ...quiet,
        services: [jobs],
        events: { dispatch: { timer: false } },
      }),
    ).pipe(
      Layer.provide(Layer.succeed(RecordingHooks)(hooks(log))),
      Layer.provideMerge(
        Layer.effectDiscard(Effect.orDie(Brick.syncSchema(database))).pipe(
          Layer.provideMerge(database.layer),
        ),
      ),
      Layer.provide(HttpRouter.layer),
    );
    /** Runs `body` in a transaction of the app, and returns what was logged and how many events were kept. */
    const inTransaction = (body: Effect.Effect<void, unknown>) =>
      Effect.gen(function* () {
        const brick = yield* Brick.RunningApp;
        yield* brick
          .run(
            Effect.gen(function* () {
              const db = yield* database.Database;
              yield* Brick.runInTransaction(db, () =>
                Effect.tap(body, () => Effect.sync(() => log.push("commit"))),
              );
            }),
          )
          .pipe(Effect.exit);
        return { log, delivered: yield* brick.drain };
      }).pipe(Effect.provide(live), Effect.runPromise);
    const emit = Brick.emitEvent(jobs.events.made, {});
    const nested = <E>(body: Effect.Effect<void, E>) =>
      Effect.flatMap(database.Database, (db) =>
        Brick.runInTransaction(db, () => body),
      ) as Effect.Effect<void, E>;
    return { jobs, emit, nested, inTransaction };
  };
  const logged = (log: string[]): RecordingHooks => ({
    onRecording: Effect.sync(() => void log.push("recording")),
    onRecorded: Effect.sync(() => void log.push("recorded")),
  });

  it("run once each, before and after the commit, however many events", async () => {
    const { emit, nested, inTransaction } = makeQueue(logged);
    const body = Effect.andThen(Effect.andThen(emit, emit), nested(emit));
    expect(await inTransaction(body)).toEqual({
      log: ["recording", "commit", "recorded"],
      delivered: 3,
    });
  });

  it("run onRecorded never after a rollback", async () => {
    const { emit, inTransaction } = makeQueue(logged);
    expect(
      await inTransaction(Effect.andThen(emit, Effect.fail("no"))),
    ).toEqual({ log: ["recording"], delivered: 0 });
  });

  it("run onRecording again when the savepoint it ran in rolled back", async () => {
    const { emit, nested, inTransaction } = makeQueue(logged);
    const undone = nested(Effect.andThen(emit, Effect.fail("no"))).pipe(
      Effect.ignore,
    );
    expect(await inTransaction(Effect.andThen(undone, emit))).toEqual({
      log: ["recording", "recording", "commit", "recorded"],
      delivered: 1,
    });
  });

  it("do not run for a transaction that records nothing", async () => {
    const { jobs, inTransaction } = makeQueue(logged);
    expect(
      await inTransaction(Brick.emitEvent(jobs.events.ignored, {})),
    ).toEqual({ log: ["commit"], delivered: 0 });
  });

  it("undo the transaction when onRecording fails, and keep it when onRecorded does", async () => {
    const before = makeQueue(() => ({ onRecording: Effect.die("no queue") }));
    expect((await before.inTransaction(before.emit)).delivered).toBe(0);
    const after = makeQueue(() => ({ onRecorded: Effect.die("no queue") }));
    expect((await after.inTransaction(after.emit)).delivered).toBe(1);
  });
});
