import { expect, it, spyOn, onTestFinished } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  Cause,
  Data,
  Effect,
  ErrorReporter,
  Exit,
  Layer,
  Logger,
  References,
  Schema,
  type Context,
} from "effect";
import { HttpEffect, HttpRouter, HttpServer } from "effect/http";
import { Workflow, WorkflowEngine } from "effect/workflow";
import * as Brick from "../src";
import { logLineOf, tellWith } from "../src/failures";
import { waitFor } from "./events-helpers";
import { track } from "./helpers";
import { schedule, scheduleTable } from "../../schedules/src";
import { durable, workflowEngine } from "../../workflows/src";
import { webhook } from "../../webhooks/src";
import { rawSocket, socket } from "../../sockets/src";
import { recordSpans } from "./record-spans";

const items = sqliteTable("items", { id: text("id").primaryKey() });
let made = 0;

/** Tools that keep what they are given, as an app would plug them in. */
function tools(also?: (failure: Brick.ReportedFailure) => unknown) {
  const reports: Brick.ReportedFailure[] = [];
  const lines: { message: string; cause: string }[] = [];
  return {
    reports,
    /** The reports whose error says `text`. */
    of: (text: string) =>
      reports.filter(({ error }) => String(error.message).includes(text)),
    logged: (text: string) =>
      lines.filter(({ message, cause }) =>
        `${message} ${cause}`.includes(text),
      ),
    lines,
    layer: Layer.mergeAll(
      Brick.reportFailures((failure) => {
        reports.push(failure);
        return also?.(failure);
      }),
      Logger.layer([
        Logger.make(({ message, cause }) => {
          lines.push({
            message: (Array.isArray(message) ? message : [message])
              .map((part) =>
                typeof part === "string" ? part : Bun.inspect(part),
              )
              .join(" "),
            cause: cause.reasons.length ? Cause.pretty(cause) : "",
          });
        }),
      ]),
    ),
  };
}

const boom = (place: string) => Effect.die(new Error(`boom ${place}`));
const Empty = Schema.Struct({});

/** An app with every part that can fail, and a caller for each. */
function crashing(
  extra: Partial<Brick.AppOptions> = {},
  given = tools(),
  layers: Layer.Layer<never, any, any>[] = [],
) {
  const name = `crash${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: {
      items,
      outbox: Brick.outboxTable("sqlite"),
      schedules: scheduleTable("sqlite"),
    },
  });
  const service = Brick.Service(name, {
    database,
    events: { made: Empty, flowed: Empty },
  });
  const declare = (
    action: string,
    execute: (args: any) => Effect.Effect<any, any, any>,
    rest: object = {},
  ) =>
    service.action({
      name: action,
      public: true,
      input: Empty,
      execute,
      ...rest,
    } as never) as unknown as Brick.AnyAction;
  const die = declare("die", () => boom("action"));
  declare("nested", () =>
    (die.run as (input: object) => Effect.Effect<any>)({}),
  );
  declare("missing", () =>
    Effect.fail(new Brick.NotFound({ message: "boom expected" })),
  );
  declare("unsent", () => Effect.succeed({ big: 1n }));
  declare("slow", () => Effect.never);
  declare("emit", () => Brick.emitEvent(service.events.made, {}));
  declare("flow", () => Brick.emitEvent(service.events.flowed, {}));
  declare("typed", () => Effect.succeed({}), {
    input: Schema.Struct({ id: Schema.String }),
  });
  webhook(service, {
    name: "hook",
    verify: () => Effect.succeed(true),
    replay: false,
    input: Empty,
    execute: () => boom("webhook"),
  });
  service.listener({
    name: "hears",
    on: service.events.made,
    maxAttempts: 1,
    run: () => boom("listener"),
  });
  service.listener({
    name: "flows",
    on: service.events.flowed,
    run: durable(() => boom("workflow")),
  });
  schedule(service, {
    name: `tick-${name}`,
    every: "1h",
    maxAttempts: 1,
    run: () => boom("schedule"),
  });
  socket(service, {
    name: "live",
    public: true,
    input: { hit: Schema.Null },
    output: { pong: Schema.Null },
    handlers: { hit: () => boom("socket") },
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      endpoints: [
        { method: "GET", path: "/raw", handler: () => boom("endpoint") },
      ],
      layer: Layer.mergeAll(
        Layer.effectDiscard(Brick.syncSchema(database)).pipe(
          Layer.provide(database.layer),
        ),
        workflowEngine(database),
        Brick.background("loop", boom("background"), { every: "1 hour" }),
        given.layer,
        ...layers,
      ) as unknown as Layer.Layer<never, any, never>,
      ...extra,
    }) as unknown as Brick.App,
  );
  const post = (path: string, body: unknown = {}, init: RequestInit = {}) =>
    app.fetch(`http://x/api/${name}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": "req-1" },
      body: JSON.stringify(body),
      ...init,
    });
  return { app, name, post, die, service, ...given };
}

it("reports and logs a crash once, in each place that can have one", async () => {
  const plugin = Brick.Plugin({
    name: "@test/breaks",
    app: ({ middleware }) => {
      middleware(({ request }) =>
        request.url.endsWith("/plugged")
          ? boom("plugin")
          : Effect.succeed(undefined),
      );
    },
  });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { app, name, post, die, of, logged, reports } = crashing({
      plugins: [plugin()],
      onError: () => boom("hook"),
    });
    const server = app.listen(0);
    await app.start();

    expect((await post("die")).status).toBe(500);
    expect((await post("hook")).status).toBe(500);
    expect((await app.fetch("http://x/raw")).status).toBe(500);
    expect((await app.fetch("http://x/plugged")).status).toBe(500);
    expect((await post("unsent")).status).toBe(500);
    await app.events!.start();
    expect((await post("emit")).status).toBe(200);
    expect((await post("flow")).status).toBe(200);
    await app.events!.schedules!.trigger(`tick-${name}`);
    const ws = new WebSocket(
      `ws://localhost:${server.port}/api/${name}/live`,
      "brick.v1",
    );
    ws.onopen = () => ws.send(JSON.stringify({ event: "hit", data: null }));

    const service = name;
    const ids = {
      requestId: "req-1",
      traceId: expect.any(String) as unknown as string,
    };
    const places: [string, Partial<Brick.FailurePlace>][] = [
      ["boom action", { place: "action", service, name: "die", ...ids }],
      ["boom webhook", { place: "webhook", service, name: "hook", ...ids }],
      ["boom endpoint", { place: "endpoint", name: "GET /raw" }],
      ["boom plugin", { place: "plugin" }],
      ["BigInt", { place: "action", service, name: "unsent", ...ids }],
      ["boom listener", { place: "listener", name: "hears", attempt: 1 }],
      ["boom schedule", { place: "schedule", name: `tick-${name}` }],
      ["boom workflow", { place: "workflow", name: "flows" }],
      ["boom background", { place: "background", name: "loop" }],
      ["boom socket", { place: "socket", service, name: "live" }],
    ];
    await waitFor(() => places.every(([text]) => of(text).length > 0), 10_000);
    await Bun.sleep(50);
    for (const [text, where] of places) {
      expect([text, of(text).length]).toEqual([text, 1]);
      expect(of(text)[0]!.where).toMatchObject(where);
      expect(of(text)[0]!.error).toBeInstanceOf(Error);
      expect([text, logged(text).length]).toEqual([text, 1]);
    }
    // The hook that fails on every 5xx is told of each time, and changes no answer.
    expect(of("boom hook").length).toBe(5);

    // In the process, where the caller gets the failure too.
    const before = reports.length;
    const exit = await app
      .runPromise((die.run as (i: object) => Effect.Effect<any>)({}))
      .catch((error) => error);
    expect(exit).toBeInstanceOf(Brick.InternalServerError);
    expect(reports.length).toBe(before + 1);
    expect(reports.at(-1)!.where).toMatchObject({ place: "action", service });

    // Nothing of these went to the console: the app has a logger of its own.
    expect(
      errors.mock.calls.filter((c) => c.join(" ").includes("boom")),
    ).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});

it("reports a failure that passes through a second action once, where it happened", async () => {
  const { post, of, logged } = crashing();
  expect((await post("nested")).status).toBe(500);
  expect(of("boom action").map(({ where }) => where!.name)).toEqual(["die"]);
  expect(logged("boom action")).toHaveLength(1);
});

it("reports no expected error, and no client that left", async () => {
  const { post, app, reports } = crashing();
  await app.start();
  await waitFor(() => reports.length === 1);
  expect((await post("missing")).status).toBe(404);
  expect((await post("typed", { id: 1 })).status).toBe(400);
  expect((await post("nowhere")).status).toBe(404);
  const left = new AbortController();
  const answer = post("slow", {}, { signal: left.signal });
  await Bun.sleep(20);
  left.abort();
  await Promise.resolve(answer).catch(() => {});
  await Bun.sleep(20);
  expect(reports.map(({ where }) => where!.place)).toEqual(["background"]);
});

it("keeps answering when a tool throws, rejects or never settles", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const seen: string[] = [];
    const broken = {
      ...tools(),
      layer: Layer.mergeAll(
        Brick.reportFailures(
          () => {
            throw new Error("tool threw");
          },
          () => Promise.reject(new Error("tool rejected")),
          () => new Promise(() => {}),
          ({ error }) => void seen.push(error.message),
        ),
        Logger.layer([
          Logger.make(() => {
            throw new Error("logger threw");
          }),
        ]),
      ),
    };
    let beats = 0;
    const { post, app } = crashing({}, broken, [
      Brick.background(
        "beats",
        Effect.suspend(() => {
          beats++;
          return boom("beat");
        }),
        { every: "10 millis" },
      ),
    ]);
    const answer = await post("die");
    expect(answer.status).toBe(500);
    expect(await answer.json()).toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      requestId: "req-1",
    });
    await app.events!.start();
    await post("emit");
    await waitFor(() => seen.includes("boom listener") && beats > 3);
    expect(seen).toContain("boom action");
    const printed = errors.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("tool threw");
    expect(printed).toContain("tool rejected");
    // A logger that throws loses no line.
    expect(printed).toContain("logger threw");
    expect(printed).toContain("boom action");
  } finally {
    errors.mockRestore();
  }
});

it("reports each attempt of a listener, also when it fails with the same object", async () => {
  const same = new Error("boom again");
  const name = `again${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: { outbox: Brick.outboxTable("sqlite") },
  });
  const service = Brick.Service(name, { database, events: { made: Empty } });
  service.listener({
    name: "again",
    on: service.events.made,
    maxAttempts: 2,
    run: () => Effect.die(same),
  });
  const given = tools();
  const app = track(
    Brick.App({
      services: [service],
      layer: Layer.mergeAll(
        Layer.effectDiscard(Brick.syncSchema(database)).pipe(
          Layer.provide(database.layer),
        ),
        given.layer,
      ),
    }),
  );
  await app.start();
  await app.runPromise(Brick.emitEvent(service.events.made, {}));
  await waitFor(async () => {
    await app.events!.drain();
    return given.reports.length === 2;
  });
  expect(given.reports.map(({ where }) => where!.attempt)).toEqual([1, 2]);
});

it("hands over no header, body, refused value or Sensitive field", async () => {
  const given = tools();
  const name = `secret${++made}`;
  const service = Brick.Service(name);
  const Card = Schema.Struct({
    card: Brick.Sensitive(Schema.String),
    note: Schema.String,
  });
  service.action({
    name: "pay",
    public: true,
    input: Card,
    output: Empty,
    execute: ({ input }: any) =>
      Effect.die(
        Object.assign(
          new Error(`declined ${input.card as unknown as string}`),
          {
            name: `Card(${input.card as unknown as string})`,
          },
        ),
      ),
  } as never);
  service.action({
    name: "refused",
    public: true,
    input: Schema.Struct({ note: Schema.String }),
    output: Schema.Struct({ n: Schema.Number }),
    execute: ({ input }: any) => Effect.succeed({ n: input.note }),
  } as never);
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: given.layer,
    }),
  );
  for (const action of ["pay", "refused"]) {
    const answer = await app.fetch(`http://x/api/${name}/${action}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer header-secret",
        cookie: "session=cookie-secret",
      },
      body: JSON.stringify(
        action === "pay"
          ? { card: "4242-card-secret", note: "body-value" }
          : { note: "body-value" },
      ),
    });
    expect(answer.status).toBe(500);
  }
  expect(given.reports).toHaveLength(2);
  const text = Bun.inspect(given.reports, { depth: 12 });
  for (const secret of [
    "header-secret",
    "cookie-secret",
    "4242-card-secret",
    "body-value",
  ])
    expect(text).not.toContain(secret);
  expect(given.reports[0]!.error.message).toBe("declined [REDACTED]");
});

it("tells Effect's own ErrorReporter of the place, and gives its fiber no request", async () => {
  const seen: { where: unknown; services: string[] }[] = [];
  const Reports = ErrorReporter.layer([
    ErrorReporter.make(({ fiber }) => {
      seen.push({
        where: fiber.getRef(Brick.CurrentFailurePlace),
        services: [...(fiber.context as any).mapUnsafe.keys()],
      });
    }),
  ]);
  const { post, name } = crashing({}, { ...tools(), layer: Reports as never });
  await post("die");
  const mine = seen.find(({ where }) => (where as any).place === "action")!;
  expect(mine.where).toMatchObject({ service: name, name: "die" });
  expect(mine.services.join()).not.toMatch(/HttpServerRequest|Database|Call/);
});

it("reports a defect of a workflow of your own, and not a failure it declares", async () => {
  class Declined extends Schema.TaggedError<Declined>()("Declined", {}) {}
  const Flow = Workflow.make("Refund", {
    payload: { id: Schema.String },
    error: Declined,
    idempotencyKey: ({ id }) => id,
  });
  const name = `flow${++made}`;
  const database = Brick.Database(name, { sqlite: ":memory:", tables: {} });
  const engine = workflowEngine(database);
  const given = tools();
  const service = Brick.Service(name, { database });
  const app = track(
    Brick.App({
      services: [service],
      layer: Layer.mergeAll(
        engine,
        Flow.toLayer(({ id }) =>
          id === "typed" ? Effect.fail(new Declined()) : boom("refund"),
        ).pipe(Layer.provide(engine)),
        given.layer,
      ),
    }),
  );
  await app.start();
  for (const id of ["typed", "crash"])
    await app
      .runPromise(
        Flow.execute({ id }) as Effect.Effect<
          unknown,
          unknown,
          WorkflowEngine.WorkflowEngine
        >,
      )
      .catch(() => {});
  await waitFor(() => given.reports.length > 0);
  await Bun.sleep(20);
  expect(given.reports.map(({ where }) => where)).toEqual([
    { place: "workflow", name: "Refund" },
  ]);
  expect(given.logged("boom refund")).toHaveLength(1);
});

it("hands over no value that a failed query was given", async () => {
  const given = tools();
  const name = `query${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: { items },
  });
  const service = Brick.Service(name, { database });
  service.action({
    name: "add",
    public: true,
    input: Schema.Struct({ id: Schema.String }),
    output: Empty,
    // The table was never made.
    execute: function* ({ input, ctx }) {
      yield* ctx.db.insert(items).values(input);
      return {};
    },
  });
  const app = track(Brick.App({ services: [service], layer: given.layer }));
  const answer = await app.fetch(`http://x/api/${name}/add`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "ada@example.com" }),
  });
  expect(answer.status).toBe(500);
  expect(given.reports).toHaveLength(1);
  expect(given.reports[0]!.error.message).toContain("Failed query");
  expect(Bun.inspect(given.reports, { depth: 12 })).not.toContain("ada@");
});

it("keeps the secrets of a call out of what an action that it runs reports", async () => {
  const given = tools();
  const name = `inner${++made}`;
  const service = Brick.Service(name);
  const charge = service.action({
    name: "charge",
    public: true,
    input: Schema.Struct({ token: Schema.String }),
    output: Empty,
    execute: ({ input }) => Effect.die(new Error(`refused ${input.token}`)),
  });
  service.action({
    name: "pay",
    public: true,
    input: Schema.Struct({ card: Brick.Sensitive(Schema.String) }),
    output: Empty,
    execute: ({ input }: any) =>
      charge.run({ token: input.card as unknown as string }),
  } as never);
  const app = track(Brick.App({ services: [service], layer: given.layer }));
  await app.fetch(`http://x/api/${name}/pay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ card: "4242-card-secret" }),
  });
  expect(given.reports).toHaveLength(1);
  expect(Bun.inspect(given.reports, { depth: 12 })).not.toContain("4242");
  expect(JSON.stringify(given.lines)).not.toContain("4242");
});

it("names the listener in one more line when an action that it ran has failed", async () => {
  const name = `through${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: { outbox: Brick.outboxTable("sqlite") },
  });
  const service = Brick.Service(name, { database, events: { made: Empty } });
  const die = service.action({
    name: "die",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => boom("inside"),
  });
  service.listener({
    name: "calls",
    on: service.events.made,
    maxAttempts: 1,
    run: () => die.run({}),
  });
  const given = tools();
  const app = track(
    Brick.App({
      services: [service],
      layer: Layer.mergeAll(
        Layer.effectDiscard(Brick.syncSchema(database)).pipe(
          Layer.provide(database.layer),
        ),
        given.layer,
      ),
    }),
  );
  await app.start();
  await app.runPromise(Brick.emitEvent(service.events.made, {}));
  await app.events!.drain();
  expect(given.reports.map(({ where }) => where!.place)).toEqual(["action"]);
  expect(given.logged("boom inside")).toHaveLength(1);
  expect(given.logged("Listener 'calls' failed (attempt 1)")).toHaveLength(1);
});

it("reports from an app that an Effect app hosts, with the tools of either", async () => {
  const theirs = tools();
  const own = tools();
  const name = `hosted${++made}`;
  const service = Brick.Service(name);
  service.action({
    name: "die",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => boom("hosted"),
  });
  for (const [mine, layer, given] of [
    [undefined, theirs.layer, theirs],
    [
      Layer.mergeAll(
        own.layer,
        Brick.background("loop", boom("beside"), { every: "1 hour" }),
      ),
      Layer.empty,
      own,
    ],
  ] as const) {
    const app = Brick.App({
      services: [service],
      docs: false,
      ...(mine && { layer: mine }),
    });
    const { handler, dispose } = HttpRouter.toWebHandler(
      Brick.layer(app).pipe(
        Layer.provide(HttpServer.layerServices),
        Layer.provide(layer),
      ),
      { disableLogger: true },
    );
    const answer = await handler(
      new Request(`http://x/api/${name}/die`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(answer.status).toBe(500);
    if (mine) await waitFor(() => given.of("boom beside").length > 0);
    expect(given.of("boom hosted").map(({ where }) => where?.name)).toEqual([
      "die",
    ]);
    await dispose();
  }
});

it("reports a crash in a raw socket, and of an afterCommit hook", async () => {
  const given = tools();
  const name = `raw${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: { items },
  });
  const service = Brick.Service(name, { database });
  rawSocket(service, {
    name: "bytes",
    public: true,
    message: () => boom("raw"),
  });
  Brick.crud(service, {
    name: "item",
    table: items,
    access: "public",
    fields: { id: { read: true, create: true } },
    hooks: { afterCommit: () => boom("commit") },
  } as never);
  const app = track(
    Brick.App({
      services: [service],
      requestLogging: false,
      layer: Layer.mergeAll(
        Layer.effectDiscard(Brick.syncSchema(database)).pipe(
          Layer.provide(database.layer),
        ),
        given.layer,
      ),
    }),
  );
  const { port } = app.listen(0);
  const ws = new WebSocket(`ws://localhost:${port}/api/${name}/bytes`);
  ws.onopen = () => ws.send("x");
  const answer = await fetch(`http://localhost:${port}/api/${name}/item`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "one" }),
  });
  expect(answer.status).toBeLessThan(300);
  await waitFor(() => given.reports.length >= 2);
  expect(given.reports.map(({ where }) => where!.place).toSorted()).toEqual([
    "hook",
    "socket",
  ]);
  expect(given.logged("boom raw")).toHaveLength(1);
});

it.each([true, false])(
  "reports an answer that is lost after its call, once, with telemetry %p",
  async (telemetry) => {
    const given = tools();
    const name = `lost${++made}`;
    const service = Brick.Service(name);
    const declare = (action: string, execute: () => Effect.Effect<any, any>) =>
      service.action({
        name: action,
        public: true,
        input: Empty,
        execute,
      } as never);
    declare(
      "changed",
      () =>
        Effect.as(
          HttpEffect.appendPreResponseHandler(() => boom("handler") as never),
          {},
        ) as never,
    );
    declare("unsendable", () =>
      Effect.fail(new Brick.Conflict({ message: "odd", details: { n: 1n } })),
    );
    if (telemetry) onTestFinished(recordSpans());
    const app = track(
      Brick.App({
        services: [service],
        docs: false,
        requestLogging: false,
        layer: given.layer,
      }),
    );
    await app.start();
    for (const [action, text] of [
      ["changed", "boom handler"],
      ["unsendable", "BigInt"],
    ] as const) {
      const answer = await app.fetch(`http://x/api/${name}/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-lost",
        },
        body: "{}",
      });
      expect([action, answer.status]).toEqual([action, 500]);
      expect([action, given.of(text).length]).toEqual([action, 1]);
      expect([action, given.logged(text).length]).toEqual([action, 1]);
      expect(given.of(text)[0]!.where).toMatchObject({
        place: "action",
        service: name,
        name: action,
        requestId: "req-lost",
        traceId: answer.headers.get("x-trace-id") ?? expect.any(String),
      });
    }
  },
);

/** An app with an outbox, a service that has one event, and what `declare` adds. */
async function withEvents(
  given: ReturnType<typeof tools>,
  declare: (service: any) => void,
  layers: Layer.Layer<never, any, any>[] = [],
  extra: Partial<Brick.AppOptions> = {},
) {
  const name = `told${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: { outbox: Brick.outboxTable("sqlite") },
  });
  const service = Brick.Service(name, {
    database,
    events: { made: Empty, again: Empty },
  });
  declare(service);
  const app = track(
    Brick.App({
      ...extra,
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Layer.mergeAll(
        Layer.effectDiscard(Brick.syncSchema(database)).pipe(
          Layer.provide(database.layer),
        ),
        given.layer,
        ...layers,
      ) as Layer.Layer<never, any, never>,
    }),
  );
  await app.start();
  const post = (action: string, body: object = {}) =>
    app.fetch(`http://x/api/${name}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const emit = async () => {
    await app.runPromise(Brick.emitEvent(service.events.made, {}));
    await app.events!.drain();
  };
  return { app, post, emit };
}

it("reports every failure with an error that the app keeps and fails with again", async () => {
  const given = tools();
  const down = new Brick.BrickError({
    code: "DOWN",
    status: 503,
    message: "boom shared",
  });
  const { post, emit } = await withEvents(given, (service) => {
    const fails = service.action({
      name: "fails",
      public: true,
      input: Empty,
      output: Empty,
      execute: () => Effect.fail(down),
    });
    service.action({
      name: "outer",
      public: true,
      input: Empty,
      output: Empty,
      execute: () => fails.run({}),
    });
    service.listener({
      name: "uses",
      on: service.events.made,
      maxAttempts: 1,
      run: () => Effect.fail(down),
    });
  });
  for (const action of ["fails", "fails", "outer"])
    expect((await post(action)).status).toBe(503);
  await emit();
  expect(given.of("boom shared").map(({ where }) => where!.name)).toEqual([
    "fails",
    "fails",
    "fails",
    "uses",
  ]);
  expect(given.logged("boom shared")).toHaveLength(4);
});

it("reports a new defect beside a failure that was told of, and only that", async () => {
  const given = tools();
  const { emit } = await withEvents(given, (service) => {
    const die = service.action({
      name: "die",
      public: true,
      input: Empty,
      output: Empty,
      execute: () => boom("first"),
    });
    service.listener({
      name: "cleans",
      on: service.events.made,
      maxAttempts: 1,
      run: () => Effect.ensuring(die.run({}), boom("second")),
    });
  });
  await emit();
  expect(given.reports.map(({ error }) => error.message)).toEqual([
    "boom first",
    "boom second",
  ]);
});

it("reports a retry() that throws, and a workflow of a listener that cannot start", async () => {
  const given = tools();
  const engine = Layer.effect(
    WorkflowEngine.WorkflowEngine,
    Effect.map(WorkflowEngine.WorkflowEngine, (real) => ({
      ...real,
      execute: () => boom("start") as never,
    })),
  ).pipe(Layer.provide(WorkflowEngine.layerMemory));
  const { emit } = await withEvents(
    given,
    (service) => {
      service.listener({
        name: "retries",
        on: service.events.made,
        maxAttempts: 1,
        retry: () => {
          throw new Error("boom policy");
        },
        run: () => boom("run"),
      });
      service.listener({
        name: "starts",
        on: service.events.made,
        maxAttempts: 1,
        run: durable(() => Effect.void),
      });
    },
    [engine],
  );
  await emit();
  for (const [text, name] of [
    ["boom policy", "retries"],
    ["boom run", "retries"],
    ["boom start", "starts"],
  ] as const) {
    expect(given.of(text).map(({ where }) => where)).toEqual([
      expect.objectContaining({ place: "listener", name }),
    ]);
    expect(given.logged(text)).toHaveLength(1);
  }
});

it("reports a workflow that an action waits for once", async () => {
  const name = `waits${++made}`;
  const given = tools();
  const database = Brick.Database(name, { sqlite: ":memory:", tables: {} });
  const engine = workflowEngine(database);
  const Flow = Workflow.make(name, {
    payload: { id: Schema.String },
    idempotencyKey: ({ id }) => id,
  });
  const service = Brick.Service(name, { database });
  service.action({
    name: "go",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => Effect.as(Flow.execute({ id: "1" }), {}) as never,
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Layer.mergeAll(
        engine,
        Flow.toLayer(() => boom("awaited")).pipe(Layer.provide(engine)),
        given.layer,
      ),
    }),
  );
  await app.start();
  const answer = await app.fetch(`http://x/api/${name}/go`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(answer.status).toBe(500);
  expect(given.of("boom awaited").map(({ where }) => where!.place)).toEqual([
    "workflow",
  ]);
  expect(given.logged("boom awaited")).toHaveLength(1);
});

it("reports a background failure from before the app's layer is built, past a reporter that throws", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const seen: string[] = [];
    const reporter = (report: ErrorReporter.ErrorReporter["report"]) => ({
      [ErrorReporter.TypeId]: ErrorReporter.TypeId,
      report,
    });
    const app = track(
      Brick.App({
        services: [],
        layer: Layer.mergeAll(
          ErrorReporter.layer([
            reporter(() => {
              throw new Error("reporter threw");
            }),
            reporter(({ cause }) => void seen.push(Cause.pretty(cause))),
          ] as never),
          Brick.background("early", boom("early")),
          Layer.effectDiscard(Effect.sleep("30 millis")),
        ),
      }),
    );
    await app.start();
    await waitFor(() => seen.length > 0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("boom early");
  } finally {
    errors.mockRestore();
  }
});

it("tells a logger and a reporter that stand beside others with mergeWithExisting once", async () => {
  const lines: string[] = [];
  const reports: string[] = [];
  const service = Brick.Service(`merged${++made}`);
  service.action({
    name: "die",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => Effect.andThen(Effect.log("a line"), boom("merged")),
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Layer.mergeAll(
        Brick.background("loop", boom("beside")),
        Logger.layer(
          [
            Logger.make(({ message, cause }) => {
              lines.push(`${String(message)} ${Cause.pretty(cause)}`);
            }),
          ],
          { mergeWithExisting: true },
        ),
        ErrorReporter.layer(
          [
            {
              [ErrorReporter.TypeId]: ErrorReporter.TypeId,
              report: ({ cause }) => void reports.push(Cause.pretty(cause)),
            } as ErrorReporter.ErrorReporter,
          ],
          { mergeWithExisting: true },
        ),
      ),
    }),
  );
  await app.start();
  await app.fetch(`http://x/api/merged${made}/die`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  await waitFor(() => reports.length >= 2);
  const count = (all: string[], text: string) =>
    all.filter((one) => one.includes(text)).length;
  for (const text of ["a line", "boom merged", "boom beside"])
    expect([text, count(lines, text)]).toEqual([text, 1]);
  for (const text of ["boom merged", "boom beside"])
    expect([text, count(reports, text)]).toEqual([text, 1]);
});

it("logs no value that a schema refused, and reports no error marked with ErrorReporter.ignore", () => {
  const given = tools();
  const services = Effect.runSync(
    Effect.scoped(Layer.build(given.layer)),
  ) as Context.Context<never>;
  const refused = Effect.runSyncExit(
    Schema.decodeUnknownEffect(
      Schema.Record(Schema.String, Schema.Number) as never,
    )({ "ada@example.com": "x" }) as Effect.Effect<unknown, unknown>,
  );
  if (!Exit.isFailure(refused)) throw new Error("It was accepted");
  tellWith(services, "refused", refused.cause, { place: "listener" });
  expect(given.lines).toHaveLength(1);
  expect(JSON.stringify(given.lines)).not.toContain("ada@");
  const expected = Object.assign(new Error("ignored"), {
    [ErrorReporter.ignore]: true,
  });
  tellWith(services, "ignored", Cause.die(expected), { place: "listener" });
  expect(given.reports.map(({ error }) => error.name)).toEqual(["SchemaError"]);
  expect(given.lines).toHaveLength(2);
});

it("tells of a socket handler that interrupts itself", async () => {
  const given = tools();
  const name = `stops${++made}`;
  const service = Brick.Service(name);
  socket(service, {
    name: "live",
    public: true,
    input: { hit: Schema.Null },
    output: { pong: Schema.Null },
    handlers: { hit: () => Effect.interrupt },
  });
  const app = track(
    Brick.App({ services: [service], docs: false, layer: given.layer }),
  );
  const { port } = app.listen(0);
  const ws = new WebSocket(
    `ws://localhost:${port}/api/${name}/live`,
    "brick.v1",
  );
  ws.onopen = () => ws.send(JSON.stringify({ event: "hit", data: null }));
  const code = await new Promise((resolve) => {
    ws.onclose = (event) => resolve(event.code);
  });
  expect(code).toBe(1011);
  expect(given.logged("It was interrupted")).toHaveLength(1);
});

it("keeps a failure on the span of its call when the app has a logger of its own", async () => {
  const capture = Symbol.for("brickkit.logs.capture");
  const listeners = Symbol.for("brickkit.core.telemetry.listeners");
  const globals = globalThis as unknown as Record<symbol, any>;
  const before = globals[capture];
  const spans: unknown[] = [];
  const listen = (batch: unknown[]) => void spans.push(...batch);
  globals[capture] = true;
  (globals[listeners] ??= new Set()).add(listen);
  try {
    const { post } = crashing();
    await post("die");
    await waitFor(() => JSON.stringify(spans).includes("Unexpected action"));
    expect(
      JSON.stringify(spans).match(/Unexpected action error/g),
    ).toHaveLength(1);
  } finally {
    globals[capture] = before;
    globals[listeners].delete(listen);
  }
});

it("answers the same when a tool throws an error that cannot be read", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const hostile = () =>
      Object.defineProperty(new Error("hostile"), "cause", {
        get() {
          throw new Error("getter threw");
        },
      });
    for (const layer of [
      Logger.layer([
        Logger.make(() => {
          throw hostile();
        }),
      ]),
      Brick.reportFailures(
        () => {
          throw hostile();
        },
        () => Promise.reject(hostile()),
      ),
    ]) {
      const { post } = crashing({}, { ...tools(), layer: layer as never });
      expect(await (await post("die")).json()).toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
      });
    }
  } finally {
    errors.mockRestore();
  }
});

it("reports an answer that a throwing request logger loses, of an action and of an endpoint", async () => {
  const given = tools();
  const name = `logs${++made}`;
  const service = Brick.Service(name);
  service.action({
    name: "ok",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => Effect.succeed({}),
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: {
        logger: (line: string) => {
          throw new Error(`lost ${line.split(" ")[1]}`);
        },
      },
      endpoints: [
        { method: "GET", path: "/raw", handler: () => Effect.succeed({}) },
      ],
      layer: given.layer,
    }),
  );
  await app.start();
  await Promise.resolve(
    app.fetch(`http://x/api/${name}/ok`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  ).catch(() => {});
  await Promise.resolve(app.fetch("http://x/raw")).catch(() => {});
  expect(given.of("lost").map(({ where }) => where!.place)).toEqual([
    "action",
    "endpoint",
  ]);
});

it("reports once a failure that a bulk operation retells with its item", async () => {
  const given = tools();
  const name = `bulk${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: { items },
  });
  const service = Brick.Service(name, { database });
  const die = service.action({
    name: "die",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => boom("item"),
  });
  Brick.crud(service, {
    name: "item",
    table: items,
    access: "public",
    operations: { bulkCreate: true },
    fields: { id: { read: true, create: true } },
    hooks: { beforeCreate: () => die.run({}) },
  } as never);
  const app = track(
    Brick.App({
      services: [service],
      requestLogging: false,
      layer: Layer.mergeAll(
        Layer.effectDiscard(Brick.syncSchema(database)).pipe(
          Layer.provide(database.layer),
        ),
        given.layer,
      ),
    }),
  );
  const answer = await app.fetch(`http://x/api/${name}/item/bulk-create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [{ id: "one" }] }),
  });
  expect(answer.status).toBe(500);
  expect(given.reports.map(({ where }) => where!.name)).toEqual(["die"]);
});

it("hands no refused value to a reporter made with Effect's ErrorReporter", async () => {
  const seen: Cause.Cause<unknown>[] = [];
  const Reports = ErrorReporter.layer([
    ErrorReporter.make(({ cause }) => void seen.push(cause)),
  ]);
  const name = `refused${++made}`;
  const service = Brick.Service(name);
  service.action({
    name: "make",
    public: true,
    input: Schema.Struct({ note: Schema.String }),
    output: Empty,
    // The error of a schema quotes what it refuses.
    execute: ({ input }: any) =>
      Schema.decodeUnknownEffect(Schema.Number)(input.note).pipe(Effect.orDie),
  } as never);
  const app = track(Brick.App({ services: [service], layer: Reports }));
  await app.fetch(`http://x/api/${name}/make`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ note: "body-value" }),
  });
  expect(seen).toHaveLength(1);
  // The issue of a SchemaError holds the value, and a tool may serialize it.
  expect((seen[0] as any).reasons[0].defect.issue).toBeUndefined();
});

it("reports a workflow once when its result is read back, and one that does not capture defects", async () => {
  const name = `stored${++made}`;
  const given = tools();
  const database = Brick.Database(name, { sqlite: ":memory:", tables: {} });
  const engine = workflowEngine(database);
  const flow = (suffix: string) =>
    Workflow.make(`${name}${suffix}`, {
      payload: { id: Schema.String },
      idempotencyKey: ({ id }) => id,
    });
  const Stored = flow("Stored");
  const Loose = flow("Loose").annotate(Workflow.CaptureDefects, false);
  const service = Brick.Service(name, { database });
  service.action({
    name: "go",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => Effect.as(Stored.execute({ id: "1" }), {}) as never,
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Layer.mergeAll(
        engine,
        Stored.toLayer(() => boom("stored")).pipe(Layer.provide(engine)),
        Loose.toLayer(() => boom("loose")).pipe(Layer.provide(engine)),
        given.layer,
      ),
    }),
  );
  await app.start();
  // The second call finds the run in its table.
  for (let call = 0; call < 2; call++) {
    const answer = await app.fetch(`http://x/api/${name}/go`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(answer.status).toBe(500);
  }
  expect(given.of("boom stored")).toHaveLength(1);
  await app.runPromise(
    Loose.execute({ id: "1" }, { discard: true }) as Effect.Effect<unknown>,
  );
  await waitFor(() => given.of("boom loose").length > 0);
  expect(given.of("boom loose")).toHaveLength(1);
});

it("reports a cleanup that crashes beside an awaited workflow, without the workflow again", async () => {
  const name = `mixed${++made}`;
  const given = tools();
  const database = Brick.Database(name, { sqlite: ":memory:", tables: {} });
  const engine = workflowEngine(database);
  const Flow = Workflow.make(name, {
    payload: { id: Schema.String },
    idempotencyKey: ({ id }) => id,
  });
  const service = Brick.Service(name, { database });
  service.action({
    name: "go",
    public: true,
    input: Empty,
    output: Empty,
    execute: () =>
      Flow.execute({ id: "1" }).pipe(
        Effect.ensuring(boom("cleanup")),
        Effect.as({}),
      ) as never,
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Layer.mergeAll(
        engine,
        Flow.toLayer(() => boom("flow")).pipe(Layer.provide(engine)),
        given.layer,
      ),
    }),
  );
  await app.start();
  await app.fetch(`http://x/api/${name}/go`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  for (const text of ["boom flow", "boom cleanup"]) {
    expect([text, given.of(text).length]).toEqual([text, 1]);
    expect([text, given.logged(text).length]).toEqual([text, 1]);
  }
});

it("logs a line of a Sensitive call once in a logger beside Brick's", async () => {
  const lines: string[] = [];
  const reports: string[] = [];
  const service = Brick.Service(`beside${++made}`);
  service.action({
    name: "pay",
    public: true,
    input: Schema.Struct({ card: Brick.Sensitive(Schema.String) }),
    output: Empty,
    execute: () => Effect.andThen(Effect.log("a line"), boom("pay")),
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Layer.mergeAll(
        Logger.layer(
          [Logger.make(({ message }) => void lines.push(String(message)))],
          { mergeWithExisting: true },
        ),
        ErrorReporter.layer(
          [
            {
              [ErrorReporter.TypeId]: ErrorReporter.TypeId,
              report: ({ cause }) => void reports.push(Cause.pretty(cause)),
            } as ErrorReporter.ErrorReporter,
          ],
          { mergeWithExisting: true },
        ),
      ),
    }),
  );
  await app.start();
  await app.fetch(`http://x/api/beside${made}/pay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ card: "4242" }),
  });
  expect(lines.filter((line) => line.includes("a line"))).toHaveLength(1);
  expect(lines.filter((line) => line.includes("boom pay"))).toHaveLength(1);
  expect(reports).toHaveLength(1);
});

it("tells of a hook and of an upgrade that are interrupted from inside, and gives a broken endpoint answer its ids", async () => {
  const given = tools();
  const name = `inside${++made}`;
  const service = Brick.Service(name);
  rawSocket(service, {
    name: "bytes",
    public: true,
    state: () => Effect.interrupt,
    message: () => Effect.void,
  } as never);
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      onResponse: () => Effect.interrupt,
      endpoints: [
        {
          method: "GET",
          path: "/odd",
          handler: () =>
            Effect.fail(
              new Brick.Conflict({ message: "odd", details: { n: 1n } }),
            ),
        },
      ],
      layer: given.layer,
    }),
  );
  const { port } = app.listen(0);
  await fetch(`http://localhost:${port}/odd`, {
    headers: { "x-request-id": "req-odd" },
  });
  const ws = new WebSocket(`ws://localhost:${port}/api/${name}/bytes`);
  await new Promise((resolve) => {
    ws.onerror = ws.onclose = resolve;
  });
  expect(given.of("BigInt").map(({ where }) => where)).toEqual([
    expect.objectContaining({
      place: "endpoint",
      name: "GET /odd",
      requestId: "req-odd",
    }),
  ]);
  const places = given.of("was interrupted").map(({ where }) => where!.place);
  expect(new Set(places)).toEqual(new Set(["hook", "socket"]));
});

it("reports no ignored error whose cause a schema refused", () => {
  const given = tools();
  const services = Effect.runSync(
    Effect.scoped(Layer.build(given.layer)),
  ) as Context.Context<never>;
  const refused = Effect.runSync(
    Effect.flip(Schema.decodeUnknownEffect(Schema.Number)("x")),
  );
  const ignored = Object.assign(new Error("ignored", { cause: refused }), {
    [ErrorReporter.ignore]: true,
  });
  tellWith(services, "ignored", Cause.die(ignored), { place: "listener" });
  expect(given.lines).toHaveLength(1);
  expect(given.reports).toEqual([]);
});

class Down extends Schema.TaggedError<Down>()(
  "Down",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

it("reports a declared 5xx of an inner action once, however the outer one passes it on", async () => {
  const given = tools();
  const kept = new Down({ message: "boom kept" });
  const ways: Record<string, (run: Effect.Effect<any, any>) => unknown> = {
    die: Effect.orDie,
    again: (run) => Effect.catch(run, (error) => Effect.fail(error)),
    result: (run) => Effect.flatMap(Effect.result(run), Effect.fromResult),
    // These run the inner action in a fiber of its own.
    timeout: (run) => Effect.orDie(Effect.timeout(run, "5 seconds")),
    parallel: (run) =>
      Effect.orDie(Effect.all([run, Effect.void], { concurrency: 2 })),
  };
  const { post } = await withEvents(given, (service) => {
    const inner = service.action({
      name: "inner",
      public: true,
      input: Empty,
      output: Empty,
      errors: [Down],
      execute: () => Effect.fail(kept),
    });
    for (const [name, way] of Object.entries(ways))
      service.action({
        name,
        public: true,
        input: Empty,
        output: Empty,
        errors: [Down],
        execute: () => way(inner.run({})),
      });
    service.action({
      name: "retry",
      public: true,
      input: Empty,
      output: Empty,
      errors: [Down],
      execute: () => Effect.retry(inner.run({}), { times: 1 }),
    });
  });
  for (const [name, times] of [
    ...Object.keys(ways).map((way) => [way, 1] as const),
    ["retry", 2] as const,
  ]) {
    given.reports.length = given.lines.length = 0;
    expect((await post(name)).status).toBe(503);
    expect([name, given.of("boom kept").map((r) => r.where!.name)]).toEqual([
      name,
      Array(times).fill("inner"),
    ]);
    expect([name, given.logged("boom kept").length]).toEqual([name, times]);
  }
});

it("reports a cleanup that crashes beside a failure an action knows, whatever that answers", async () => {
  const given = tools();
  const { post } = await withEvents(given, (service) => {
    for (const [name, fail] of [
      ["gone", () => Effect.fail(new Brick.NotFound({ message: "gone" }))],
      ["down", () => Effect.fail(new Down({ message: "down" }))],
    ] as const)
      service.action({
        name,
        public: true,
        input: Empty,
        output: Empty,
        errors: [Down],
        execute: () =>
          Effect.ensuring(
            fail() as Effect.Effect<never, Down | Brick.NotFound>,
            boom(`beside ${name}`),
          ),
      });
    service.action({
      name: "known",
      public: true,
      input: Empty,
      output: Empty,
      execute: () =>
        Effect.ensuring(
          Effect.fail(new Brick.NotFound({ message: "gone" })),
          Effect.die(new Down({ message: "cleanup down" })),
        ),
    });
  });
  expect((await post("gone")).status).toBe(404);
  expect((await post("down")).status).toBe(503);
  expect((await post("known")).status).toBe(404);
  expect(given.reports.map(({ error }) => error.message)).toEqual([
    "boom beside gone",
    "boom beside down",
    "down",
    "cleanup down",
  ]);
  expect(given.logged("boom beside")).toHaveLength(2);
});

it("keeps the host's logger and reporter when a hosted app adds its own beside them", async () => {
  const seen: string[] = [];
  const pair = (who: string, mergeWithExisting: boolean) =>
    Layer.mergeAll(
      Logger.layer(
        [Logger.make(({ message }) => void seen.push(`${who}: ${message}`))],
        { mergeWithExisting },
      ),
      ErrorReporter.layer(
        [
          {
            [ErrorReporter.TypeId]: ErrorReporter.TypeId,
            report: () => void seen.push(`${who} report`),
          } as ErrorReporter.ErrorReporter,
        ],
        { mergeWithExisting },
      ),
    );
  const name = `both${++made}`;
  const service = Brick.Service(name);
  service.action({
    name: "die",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => Effect.andThen(Effect.log("a line"), boom("both")),
  });
  const app = Brick.App({
    services: [service],
    docs: false,
    requestLogging: false,
    layer: pair("app", true),
  });
  const { handler, dispose } = HttpRouter.toWebHandler(
    Brick.layer(app).pipe(
      Layer.provide(HttpServer.layerServices),
      Layer.provide(pair("host", false)),
    ),
    { disableLogger: true },
  );
  await handler(
    new Request(`http://x/api/${name}/die`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  await dispose();
  for (const who of ["app", "host"]) {
    expect(seen.filter((one) => one === `${who}: a line`)).toHaveLength(1);
    expect(seen.filter((one) => one === `${who} report`)).toHaveLength(1);
  }
});

it("runs a tool that returns an Effect", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const seen: string[] = [];
    const layer = Brick.reportFailures(
      ({ error }) => Effect.sync(() => void seen.push(error.message)),
      () => Effect.fail(new Error("effect tool failed")),
    );
    const { post } = crashing({}, { ...tools(), layer });
    expect((await post("die")).status).toBe(500);
    await waitFor(() => seen.includes("boom action"));
    expect(errors.mock.calls.join()).toContain("effect tool failed");
  } finally {
    errors.mockRestore();
  }
});

it("reports each of many calls at once that fail with one kept error, and each turn of a loop", async () => {
  const given = tools();
  const kept = new Down({ message: "boom kept" });
  let turns = 0;
  const service = Brick.Service(`many${++made}`);
  const inner = service.action({
    name: "inner",
    public: true,
    input: Schema.Struct({ direct: Schema.Boolean }),
    output: Empty,
    errors: [Down],
    execute: () => Effect.andThen(Effect.sleep("2 millis"), Effect.fail(kept)),
  });
  service.action({
    name: "outer",
    public: true,
    input: Schema.Struct({ direct: Schema.Boolean }),
    output: Empty,
    errors: [Down],
    execute: ({ input }) =>
      input.direct
        ? Effect.andThen(Effect.sleep("3 millis"), Effect.fail(kept))
        : Effect.orDie(inner.run(input)),
  });
  service.action({
    name: "secret",
    public: true,
    input: Schema.Struct({ card: Brick.Sensitive(Schema.String) }),
    output: Empty,
    errors: [Down],
    execute: () => Effect.fail(kept),
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Layer.mergeAll(
        given.layer,
        // The first turn's action tells of it, the second turn fails by itself.
        Brick.background(
          "loop",
          Effect.suspend(() =>
            ++turns === 1
              ? Effect.ignore(inner.run({ direct: false }))
              : turns === 2
                ? Effect.fail(kept)
                : Effect.void,
          ),
          { every: "20 millis" },
        ),
      ),
    }),
  );
  await app.start();
  await waitFor(() => turns > 2);
  expect(given.of("boom kept").map(({ where }) => where!.place)).toEqual([
    "action",
    "background",
  ]);
  given.reports.length = 0;
  const post = (action: string, body: object) =>
    app.fetch(`http://x/api/many${made}/${action}`, {
      method: "POST",
      // The same id each time, as a client may send.
      headers: { "content-type": "application/json", "x-request-id": "same" },
      body: JSON.stringify(body),
    });
  await Promise.all(
    Array.from({ length: 40 }, (_, at) =>
      post("outer", { direct: at % 2 === 0 }),
    ),
  );
  expect(given.of("boom kept")).toHaveLength(40);
  given.reports.length = 0;
  for (let call = 0; call < 2; call++) await post("secret", { card: "4242" });
  expect(given.of("boom kept")).toHaveLength(2);
});

it("tells a logger once in a Sensitive call inside another", async () => {
  const lines: string[] = [];
  const service = Brick.Service(`nested${++made}`);
  const card = Schema.Struct({ card: Brick.Sensitive(Schema.String) });
  const inner = service.action({
    name: "inner",
    public: true,
    input: card,
    output: Empty,
    execute: () => Effect.as(Effect.log("a line"), {}),
  });
  service.action({
    name: "outer",
    public: true,
    input: card,
    output: Empty,
    execute: ({ input }: any) => inner.run(input),
  } as never);
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Logger.layer(
        [Logger.make(({ message }) => void lines.push(String(message)))],
        { mergeWithExisting: true },
      ),
    }),
  );
  await app.start();
  const answer = await app.fetch(`http://x/api/nested${made}/outer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ card: "4242" }),
  });
  expect(answer.status).toBe(200);
  expect(lines.filter((line) => line.includes("a line"))).toHaveLength(1);
});

it("reports no message that a handler sends to a client that left", async () => {
  const given = tools();
  const service = Brick.Service(`gone${++made}`);
  let sent = 0;
  socket(service, {
    name: "live",
    public: true,
    input: { hit: Schema.Null },
    output: { pong: Schema.Null },
    handlers: {
      hit: ({ socket }: any) =>
        Effect.andThen(
          Effect.sleep("60 millis"),
          Effect.suspend(() => {
            sent++;
            return socket.send("pong", null);
          }),
        ),
    },
  } as never);
  const app = track(
    Brick.App({ services: [service], docs: false, layer: given.layer }),
  );
  const { port } = app.listen(0);
  const ws = new WebSocket(
    `ws://localhost:${port}/api/gone${made}/live`,
    "brick.v1",
  );
  ws.onopen = () => {
    ws.send(JSON.stringify({ event: "hit", data: null }));
    setTimeout(() => ws.close(), 20);
  };
  await waitFor(() => given.logged("Socket is closed").length > 0);
  expect(sent).toBe(1);
  expect(given.logged("Socket is closed")).toHaveLength(1);
  expect(given.reports).toEqual([]);
});

class Wrapping extends Data.TaggedError("Wrapping")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

it("keeps what a schema refused out of the errors of an AggregateError, and out of a cause", () => {
  const given = tools();
  const services = Effect.runSync(
    Effect.scoped(Layer.build(given.layer)),
  ) as Context.Context<never>;
  const refused = Effect.runSync(
    Effect.flip(
      Schema.decodeUnknownEffect(
        Schema.String.pipe(
          Schema.check(Schema.makeFilter((value: string) => `bad ${value}`)),
        ),
      )("the-secret"),
    ),
  );
  for (const error of [
    new AggregateError([refused, new Error("other")], "many"),
    new Wrapping({ message: "tagged", cause: refused }),
  ])
    tellWith(services, "refused", Cause.die(error), { place: "listener" });
  expect(given.reports).toHaveLength(2);
  const [many, tagged] = given.reports.map(({ error }) => error);
  expect((many as AggregateError).errors).toHaveLength(2);
  expect(many).toBeInstanceOf(AggregateError);
  expect(tagged).toBeInstanceOf(Wrapping);
  const all = (value: unknown, seen = new Set<unknown>()): string => {
    if (typeof value !== "object" || value === null || seen.has(value))
      return String(value);
    seen.add(value);
    return Reflect.ownKeys(value)
      .map((key) => all((value as any)[key], seen))
      .join();
  };
  expect(all(many) + all(tagged)).not.toContain("the-secret");
});

it("prints a failure whose logger rejects, and leaves no rejection behind", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const unhandled: unknown[] = [];
  const hear = (error: unknown) => void unhandled.push(error);
  process.on("unhandledRejection", hear);
  try {
    const layer = Logger.layer([
      Logger.make(async () => {
        throw new Error("logger rejected");
      }),
    ]);
    const { post } = crashing({}, { ...tools(), layer });
    expect((await post("die")).status).toBe(500);
    await Bun.sleep(20);
    const printed = errors.mock.calls.join();
    expect(printed).toContain("boom action");
    expect(printed).toContain("logger rejected");
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", hear);
    errors.mockRestore();
  }
});

it("fails an action in the process with the plain failure, as a test compares it", async () => {
  const down = new Down({ message: "down" });
  const service = Brick.Service(`plain${++made}`);
  const fails = service.action({
    name: "fails",
    public: true,
    input: Empty,
    output: Empty,
    errors: [Down],
    execute: () => Effect.fail(down),
  });
  const app = track(
    Brick.App({ services: [service], docs: false, layer: tools().layer }),
  );
  expect(await app.runPromise(Effect.exit(fails.run({})))).toEqual(
    Exit.fail(down),
  );
});

it("reports a failure of an action that an endpoint runs once, however it passes it on", async () => {
  const given = tools();
  const kept = new Down({ message: "boom kept" });
  const service = Brick.Service(`ends${++made}`);
  const inner = service.action({
    name: "inner",
    public: true,
    input: Empty,
    output: Empty,
    errors: [Down],
    execute: () => Effect.fail(kept),
  });
  const known = new Brick.BrickError({
    code: "KNOWN",
    status: 503,
    message: "boom known",
  });
  const brick = service.action({
    name: "brick",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => Effect.fail(known) as never,
  });
  const ways = {
    plain: () => inner.run({}),
    die: () => Effect.orDie(inner.run({})),
    brick: () => Effect.orDie(brick.run({})),
    own: () => Effect.fail(kept),
  };
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      endpoints: Object.entries(ways).map(([name, handler]) => ({
        method: "GET" as const,
        path: `/${name}`,
        handler,
      })) as never,
      layer: given.layer,
    }),
  );
  await app.start();
  for (const [name, place] of [
    ["plain", "action"],
    ["die", "action"],
    ["brick", "action"],
    ["own", "endpoint"],
  ] as const) {
    given.reports.length = 0;
    expect((await app.fetch(`http://x/${name}`)).status).toBe(503);
    expect([name, given.reports.map(({ where }) => where!.place)]).toEqual([
      name,
      [place],
    ]);
  }
});

it("reports a failure once when the middle action was given the ctx of the outer one", async () => {
  const given = tools();
  const kept = new Down({ message: "boom kept" });
  const { post } = await withEvents(given, (service) => {
    const inner = service.action({
      name: "inner",
      public: true,
      input: Empty,
      output: Empty,
      errors: [Down],
      execute: ({ ctx }: any) => inner2(ctx),
    });
    const last = service.action({
      name: "last",
      public: true,
      input: Empty,
      output: Empty,
      errors: [Down],
      execute: () => Effect.fail(kept),
    });
    const inner2 = (ctx: any) => Effect.orDie(last.run({}, { ...ctx }));
    service.action({
      name: "outer",
      public: true,
      input: Empty,
      output: Empty,
      errors: [Down],
      execute: ({ ctx }: any) => Effect.orDie(inner.run({}, { ...ctx })),
    });
  });
  expect((await post("outer")).status).toBe(503);
  expect(given.of("boom kept").map(({ where }) => where!.name)).toEqual([
    "last",
  ]);
});

it("answers and reports a plugin's failure that JSON cannot hold, each time", async () => {
  const given = tools();
  const odd = new Error("boom toJSON");
  const plugin = Brick.Plugin({
    name: "@test/odd",
    app: ({ middleware }) => {
      middleware(() =>
        Effect.fail(
          new Brick.Conflict({
            message: "odd",
            details: {
              toJSON() {
                throw odd;
              },
            },
          }),
        ),
      );
    },
  });
  const app = track(
    Brick.App({
      services: [],
      docs: false,
      requestLogging: false,
      plugins: [plugin()],
      layer: given.layer,
    }),
  );
  await app.start();
  for (let call = 0; call < 2; call++)
    expect((await app.fetch("http://x/any")).status).toBe(500);
  expect(given.of("boom toJSON").map(({ where }) => where!.place)).toEqual([
    "plugin",
    "plugin",
  ]);
});

it("reports a workflow that waits with its crash", async () => {
  const name = `waiting${++made}`;
  const given = tools();
  const database = Brick.Database(name, { sqlite: ":memory:", tables: {} });
  const engine = workflowEngine(database);
  const Flow = Workflow.make(name, {
    payload: { id: Schema.String },
    idempotencyKey: ({ id }) => id,
  }).annotate(Workflow.SuspendOnFailure, true);
  const app = track(
    Brick.App({
      services: [Brick.Service(name, { database })],
      docs: false,
      layer: Layer.mergeAll(
        engine,
        Flow.toLayer(() => boom("suspended")).pipe(Layer.provide(engine)),
        given.layer,
      ),
    }),
  );
  await app.start();
  await app.runPromise(
    Flow.execute({ id: "1" }, { discard: true }) as Effect.Effect<unknown>,
  );
  await waitFor(() => given.reports.length > 0);
  expect(given.of("boom suspended").map(({ where }) => where)).toEqual([
    { place: "workflow", name },
  ]);
});

it("keeps to the MinimumLogLevel of the app's layer, also in what the layer itself runs", async () => {
  const given = tools();
  const { post } = crashing({}, given, [
    Layer.succeed(References.MinimumLogLevel, "None"),
    Brick.background("quiet", boom("quiet"), { every: "10 millis" }),
  ]);
  expect((await post("die")).status).toBe(500);
  await waitFor(() => given.of("boom quiet").length > 2);
  expect(given.logged("boom action")).toEqual([]);
  // Those from before the layer was built do not know its level.
  given.lines.length = 0;
  const { length } = given.of("boom quiet");
  await waitFor(() => given.of("boom quiet").length > length + 1);
  expect(given.lines).toEqual([]);
});

it("hides the secrets of a call on the console when the app's logger throws, and lets no rejection go", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const logs = spyOn(console, "log").mockImplementation(() => {});
  const unhandled: unknown[] = [];
  const hear = (error: unknown) => void unhandled.push(error);
  process.on("unhandledRejection", hear);
  try {
    const name = `hides${++made}`;
    const database = Brick.Database(name, {
      sqlite: ":memory:",
      tables: { items },
    });
    const service = Brick.Service(name, { database });
    const seen: string[] = [];
    service.action({
      name: "pay",
      public: true,
      input: Schema.Struct({ card: Brick.Sensitive(Schema.String) }),
      output: Empty,
      // As the line of a failed audit row, which goes the same way.
      execute: ({ input }: any) =>
        logLineOf("error", `row of ${input.card as unknown as string}`).pipe(
          Effect.as({}),
        ),
    } as never);
    const app = track(
      Brick.App({
        services: [service],
        docs: false,
        requestLogging: false,
        layer: Layer.mergeAll(
          Logger.layer([
            Logger.make(() => {
              throw new Error("logger threw");
            }),
            Logger.make(({ message }) => void seen.push(String(message))),
          ]),
          Brick.background("talks", boom("talks"), { every: "5 millis" }),
        ),
      }),
    );
    await app.start();
    const answer = await app.fetch(`http://x/api/${name}/pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ card: "4242-secret" }),
    });
    expect(answer.status).toBe(200);
    // The logger after the one that throws hears of each.
    await waitFor(
      () => seen.filter((line) => line.includes("'talks' failed")).length > 2,
    );
    const printed = Bun.inspect(errors.mock.calls, { depth: 8 });
    expect(printed).toContain("row of [REDACTED]");
    expect(printed).not.toContain("4242");
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", hear);
    errors.mockRestore();
    logs.mockRestore();
  }
});

it("reports the crash alone beside an expected failure, and no ignored error of a Sensitive call", async () => {
  const given = tools();
  const { post } = await withEvents(given, (service) => {
    service.action({
      name: "both",
      public: true,
      input: Empty,
      output: Empty,
      errors: [Down],
      execute: () =>
        Effect.failCause(
          Cause.fromReasons<Down | Brick.NotFound>([
            Cause.makeFailReason(new Down({ message: "boom down" })),
            Cause.makeFailReason(new Brick.NotFound({ message: "gone" })),
          ]),
        ),
    });
    service.action({
      name: "ignored",
      public: true,
      input: Schema.Struct({
        card: Schema.optional(Brick.Sensitive(Schema.String)),
      }),
      output: Empty,
      execute: () =>
        Effect.die(
          Object.assign(new Error("ignored"), { [ErrorReporter.ignore]: true }),
        ),
    });
  });
  await post("both");
  expect(given.reports.map(({ error }) => error.message)).toEqual([
    "boom down",
  ]);
  expect((await post("ignored", { card: "4242" })).status).toBe(500);
  expect(given.reports).toHaveLength(1);
});

it("leaves the lines of the app's own layer where they were, so a logger that logs its own trouble does not hear itself", async () => {
  const logs = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const mergeWithExisting of [false, true]) {
      let sends = 0;
      const shipping = Effect.gen(function* () {
        const services = yield* Effect.context<never>();
        return Logger.make(({ message }) => {
          sends++;
          Effect.runForkWith(services)(
            Effect.tryPromise(() =>
              Promise.reject(new Error(`down: ${String(message)}`)),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("could not ship a line", cause),
              ),
            ),
          );
        });
      });
      const { post } = crashing(
        {},
        {
          ...tools(),
          layer: Logger.layer([shipping], { mergeWithExisting }) as never,
        },
      );
      await post("die");
      await Bun.sleep(60);
      // One for the crash of the action, and one for the background loop.
      expect(sends).toBe(2);
      const printed = logs.mock.calls.map((call) => String(call[1]));
      expect(printed).toContain("could not ship a line");
      logs.mockClear();
    }
  } finally {
    logs.mockRestore();
  }
});

it("keeps the log level that a part of the app lowers for itself", async () => {
  const lines: string[] = [];
  const debug = spyOn(console, "debug").mockImplementation((...args) => {
    lines.push(args.join(" "));
  });
  try {
    const app = track(
      Brick.App({
        services: [],
        layer: Layer.mergeAll(
          Logger.layer([Logger.make(() => {})], { mergeWithExisting: true }),
          Brick.background(
            "talks",
            Effect.logDebug("a detail").pipe(
              Effect.provideService(References.MinimumLogLevel, "Debug"),
            ),
            { every: "5 millis" },
          ),
        ),
      }),
    );
    await app.start();
    await waitFor(() => lines.length > 1);
    expect(lines[0]).toContain("a detail");
  } finally {
    debug.mockRestore();
  }
});

it("redacts what a Sensitive call that a background loop makes tells the app's tools", async () => {
  const given = tools();
  const service = Brick.Service(`loops${++made}`);
  const fails = service.action({
    name: "fails",
    public: true,
    input: Schema.Struct({ token: Schema.String }),
    output: Empty,
    execute: ({ input }) =>
      Effect.die(new Error(`boom refused ${input.token}`)),
  });
  const pay = service.action({
    name: "pay",
    public: true,
    input: Schema.Struct({ card: Brick.Sensitive(Schema.String) }),
    output: Empty,
    execute: ({ input }: any) =>
      logLineOf("error", `boom line ${input.card as unknown as string}`).pipe(
        Effect.andThen(fails.run({ token: input.card as unknown as string })),
      ),
  } as never) as any;
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      layer: Layer.mergeAll(
        given.layer,
        Brick.background("pays", pay.run({ card: "4242-secret" })),
      ) as Layer.Layer<never>,
    }),
  );
  await app.start();
  await waitFor(() => given.reports.length > 0);
  expect(given.reports).toHaveLength(1);
  expect(given.logged("boom line [REDACTED]")).toHaveLength(1);
  expect(given.logged("boom refused [REDACTED]")).toHaveLength(1);
  expect(
    Bun.inspect([given.reports, given.lines], { depth: 12 }),
  ).not.toContain("4242");
});

it("reports a cleanup that crashes beside an error that a socket answers", async () => {
  const given = tools();
  const name = `beside${++made}`;
  const service = Brick.Service(name);
  socket(service, {
    name: "live",
    public: true,
    input: { hit: Schema.Null },
    output: { pong: Schema.Null },
    handlers: {
      hit: () =>
        Effect.ensuring(
          Effect.fail(new Brick.NotFound({ message: "gone" })),
          boom("cleanup"),
        ),
    },
  });
  const app = track(
    Brick.App({ services: [service], docs: false, layer: given.layer }),
  );
  const { port } = app.listen(0);
  const ws = new WebSocket(
    `ws://localhost:${port}/api/${name}/live`,
    "brick.v1",
  );
  const reply = new Promise<string>((resolve) => {
    ws.onmessage = ({ data }) => {
      if (String(data).includes("$error")) resolve(String(data));
    };
  });
  ws.onopen = () => ws.send(JSON.stringify({ event: "hit", data: null }));
  expect(await reply).toContain("NOT_FOUND");
  await waitFor(() => given.reports.length > 0);
  expect(given.reports.map(({ error }) => error.message)).toEqual([
    "boom cleanup",
  ]);
  ws.close();
});

/** An app whose logger or tool stores what it is told through an action of the app, whose storage is down. */
function storing(by: "logger" | "tool", how: "sync" | "async") {
  const name = `store${++made}`;
  const seen = { told: 0, saves: 0 };
  const service = Brick.Service(name);
  const save = service.action({
    name: "save",
    public: true,
    input: Empty,
    execute: () =>
      Effect.suspend(() => {
        // An end to the loop, so that a broken fix fails the test and does not hang it.
        if (++seen.saves > 50) return Effect.void;
        const down = Effect.die(new Error("db down"));
        return how === "sync" ? down : Effect.andThen(Effect.sleep(1), down);
      }),
  } as never) as unknown as Brick.AnyAction;
  service.action({
    name: "die",
    public: true,
    input: Empty,
    execute: () => boom("action"),
  } as never);
  service.action({
    name: "ok",
    public: true,
    input: Empty,
    execute: () => Effect.succeed({}),
  } as never);
  const stored = (save.run as (input: object) => Effect.Effect<unknown>)({});
  const layer =
    by === "logger"
      ? Logger.layer([
          Effect.map(Effect.context<never>(), (context) =>
            Logger.make(() => {
              seen.told++;
              Effect.runForkWith(context)(Effect.ignoreCause(stored));
            }),
          ),
        ])
      : Brick.reportFailures(() => {
          seen.told++;
          return app.runPromise(stored);
        });
  const app: Brick.App = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: layer as Layer.Layer<never>,
    }) as unknown as Brick.App,
  );
  const post = (path: string) =>
    app.fetch(`http://x/api/${name}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  return { seen, post };
}

for (const by of ["logger", "tool"] as const)
  for (const how of ["sync", "async"] as const)
    it(`does not tell a ${by} of the failure of its own ${how} action`, async () => {
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        const { seen, post } = storing(by, how);
        expect((await post("die")).status).toBe(500);
        await Bun.sleep(300);
        expect(seen.told).toBe(1);
        expect(seen.saves).toBe(1);
        expect(Bun.inspect(errors.mock.calls, { depth: 8 })).toContain(
          "db down",
        );
        expect((await post("ok")).status).toBe(200);
        // A request of its own is no part of a telling.
        expect((await post("die")).status).toBe(500);
        await Bun.sleep(300);
        expect(seen.told).toBe(2);
        expect(seen.saves).toBe(2);
      } finally {
        errors.mockRestore();
      }
    });

/** Every string that `value` holds, under any own key. */
const everyText = (value: unknown, seen = new Set<unknown>()): string => {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || seen.has(value)) return "";
  seen.add(value);
  return Reflect.ownKeys(value)
    .map((key) => {
      const own = Object.getOwnPropertyDescriptor(value, key)!;
      return everyText(own.value, seen);
    })
    .join(" ");
};

it("reports once, and keeps the answer, when an error of a Sensitive call is hard to copy", async () => {
  const given = tools();
  const name = `hard${++made}`;
  const service = Brick.Service(name);
  const aggregate = (card: string) => {
    const error = new AggregateError([new Error(`down ${card}`)], "all down");
    error.errors.push(error);
    return error;
  };
  class Private extends Error {
    #cause = new Error("inner");
    override get cause() {
      return this.#cause;
    }
  }
  class Unreadable extends Error {
    constructor(private readonly secret: string) {
      super("unreadable");
    }
    override get cause(): unknown {
      throw new Error(this.secret);
    }
  }
  const taken = Effect.fail(new Brick.Conflict({ message: "taken" }));
  const cases: Record<string, (card: string) => Effect.Effect<unknown, any>> = {
    top: (card) => Effect.die(aggregate(card)),
    beside: (card) =>
      Effect.ensuring(taken, Effect.die(aggregate(card))) as never,
    getter: (card) =>
      Effect.ensuring(taken, Effect.die(new Private(`p ${card}`))) as never,
    swallow: (card) =>
      (inner.run as (input: object) => Effect.Effect<unknown>)({ card }).pipe(
        Effect.ignore,
        Effect.as({}),
      ),
  };
  const declare = (action: string) =>
    service.action({
      name: action,
      public: true,
      input: Schema.Struct({ card: Brick.Sensitive(Schema.String) }),
      execute: ({ input }: { input: { card: string } }) =>
        cases[action]!(input.card),
    } as never) as unknown as Brick.AnyAction;
  cases.inner = cases.top!;
  const inner = declare("inner");
  for (const action of ["top", "beside", "getter", "swallow"]) declare(action);
  cases.unreadable = (card) => Effect.die(new Unreadable(card));
  declare("unreadable");
  const app = track(
    Brick.App({ services: [service], docs: false, layer: given.layer }),
  );
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [action, status] of [
      ["top", 500],
      ["beside", 409],
      ["getter", 409],
      ["swallow", 200],
      ["unreadable", 500],
    ] as const) {
      given.reports.length = 0;
      const answer = await app.fetch(`http://x/api/${name}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ card: "4242-secret-card" }),
      });
      expect([action, answer.status]).toEqual([action, status]);
      await Bun.sleep(5);
      expect([action, given.reports.length]).toEqual([action, 1]);
      expect(everyText(given.reports)).not.toContain("4242");
    }
    expect(given.reports[0]!.error.message).toBe(
      "An error that cannot be read",
    );
  } finally {
    errors.mockRestore();
  }
});

it("prints a crash that comes after the app has stopped, past a logger that has flushed", async () => {
  const flushed: string[] = [];
  const batched = Logger.layer([
    Logger.batched(
      Logger.make(
        ({ message, cause }) => `${String(message)} ${Cause.pretty(cause)}`,
      ),
      {
        window: "1 hour",
        flush: (lines) => Effect.sync(() => void flushed.push(...lines)),
      },
    ),
  ]);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const hosted of [false, true]) {
      flushed.length = 0;
      errors.mockClear();
      const name = `late${++made}`;
      // The crash waits for the stop, however long that takes.
      const stopped = Promise.withResolvers<void>();
      const service = Brick.Service(name);
      service.action({
        name: "die",
        public: true,
        input: Empty,
        execute: () => boom("early"),
      } as never);
      service.action({
        name: "late",
        public: true,
        input: Empty,
        execute: () =>
          Effect.andThen(
            Effect.promise(() => stopped.promise),
            boom("late"),
          ),
      } as never);
      const app = Brick.App({
        services: [service],
        docs: false,
        requestLogging: false,
        ...(!hosted && { layer: batched }),
      });
      const host =
        hosted &&
        HttpRouter.toWebHandler(
          Brick.layer(app).pipe(
            Layer.provide(HttpServer.layerServices),
            Layer.provide(batched),
          ) as unknown as Layer.Layer<never, never, HttpRouter.HttpRouter>,
          { disableLogger: true },
        );
      const post = (path: string) => {
        const request = new Request(`http://x/api/${name}/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        return host ? host.handler(request as never) : app.fetch(request);
      };
      expect((await post("die")).status).toBe(500);
      const late = post("late");
      await Bun.sleep(20);
      await (host ? host.dispose() : app.stop());
      stopped.resolve();
      void Promise.resolve(late).catch(() => {});
      await waitFor(() =>
        Bun.inspect(errors.mock.calls, { depth: 8 }).includes("boom late"),
      );
      expect(flushed.join("\n")).toContain("boom early");
      expect(flushed.join("\n")).not.toContain("boom late");
      expect(Bun.inspect(errors.mock.calls, { depth: 8 })).toContain(
        "boom late",
      );
    }
  } finally {
    errors.mockRestore();
  }
});

it("does not start a slow tool again with the failure of its own work", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const now = Date.now;
  const later = spyOn(Date, "now");
  try {
    let saves = 0;
    const service = Brick.Service(`slow${++made}`);
    const save = service.action({
      name: "save",
      public: true,
      input: Empty,
      output: Empty,
      execute: () =>
        Effect.sleep("20 millis").pipe(
          Effect.andThen(
            Effect.sync(() => {
              saves++;
              // As after a database timeout of a minute.
              later.mockImplementation(() => now() + saves * 60_000);
            }),
          ),
          Effect.andThen(boom("save")),
        ),
    });
    service.action({
      name: "die",
      public: true,
      input: Empty,
      output: Empty,
      execute: () => boom("first"),
    });
    const app: Brick.App = track(
      Brick.App({
        services: [service],
        docs: false,
        requestLogging: false,
        layer: Brick.reportFailures(() => app.runPromise(save.run({}))),
      }),
    );
    await app.start();
    await app.fetch(`http://x/api/slow${made}/die`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    await waitFor(() => saves > 0);
    await Bun.sleep(100);
    expect(saves).toBe(1);
    expect(errors.mock.calls.join()).toContain("boom save");
  } finally {
    later.mockRestore();
    errors.mockRestore();
  }
});

it("keeps a mark of ErrorReporter that a class has as a getter in a Sensitive call", async () => {
  class Muted extends Error {
    get [ErrorReporter.ignore]() {
      return true;
    }
  }
  const given = tools();
  const { post } = await withEvents(given, (service) => {
    service.action({
      name: "pay",
      public: true,
      input: Schema.Struct({ card: Brick.Sensitive(Schema.String) }),
      output: Empty,
      execute: () => Effect.die(new Muted("boom muted")),
    });
  });
  expect((await post("pay", { card: "4242" })).status).toBe(500);
  expect(given.reports).toEqual([]);
  expect(given.logged("boom muted")).toHaveLength(1);
});

/** An app whose tool records an event for each failure it is told of, and a way to run every retry. */
async function emitting(declare: (service: any) => void) {
  let service: any;
  const given = tools(() =>
    // An end to the loop, so that a broken fix fails the test and does not hang it.
    given.reports.length > 20
      ? undefined
      : app.runPromise(Brick.emitEvent(service.events.made, {})),
  );
  const { app, post } = await withEvents(
    given,
    (made) => declare((service = made)),
    [],
    { events: { dispatch: { timer: false, maxBackoffMs: 1 } } },
  );
  const retry = async () => {
    for (let round = 0; round < 15; round++) {
      await Bun.sleep(10);
      await app.events!.drain();
    }
  };
  return { app, post, retry, given };
}

const dies = (service: any) =>
  service.action({
    name: "die",
    public: true,
    input: Empty,
    output: Empty,
    execute: () => boom("action"),
  });

it("does not tell the tools of the listeners of an event that a tool emits", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    let runs = 0;
    const { app, post, retry, given } = await emitting((service) => {
      dies(service);
      service.listener({
        name: "stores",
        on: service.events.made,
        maxAttempts: 3,
        run: () => (runs++, boom("listener")),
      });
    });
    expect((await post("die")).status).toBe(500);
    await retry();
    expect(given.reports.map(({ error }) => error.message)).toEqual([
      "boom action",
    ]);
    expect(runs).toBe(3);
    expect(await app.events!.counts()).toMatchObject({ dead: 1, pending: 0 });
    expect(Bun.inspect(errors.mock.calls, { depth: 8 })).toContain(
      "boom listener",
    );
  } finally {
    errors.mockRestore();
  }
});

it("does not loop through an event that the listener of a tool's event emits", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    let runs = 0;
    const { app, post, retry, given } = await emitting((service) => {
      dies(service);
      service.listener({
        name: "relays",
        on: service.events.made,
        maxAttempts: 1,
        run: () => Brick.emitEvent(service.events.again, {}),
      });
      service.listener({
        name: "stores",
        on: service.events.again,
        maxAttempts: 2,
        run: () => (runs++, boom("second")),
      });
    });
    expect((await post("die")).status).toBe(500);
    await retry();
    expect(given.reports.map(({ error }) => error.message)).toEqual([
      "boom action",
    ]);
    expect(runs).toBe(2);
    expect(await app.events!.counts()).toMatchObject({
      delivered: 1,
      dead: 1,
      pending: 0,
    });
    expect(Bun.inspect(errors.mock.calls, { depth: 8 })).toContain(
      "boom second",
    );
  } finally {
    errors.mockRestore();
  }
});

it("reports each try of a listener for an event that an action emits", async () => {
  const given = tools();
  const { app, post } = await withEvents(
    given,
    (service) => {
      service.action({
        name: "emit",
        public: true,
        input: Empty,
        output: Empty,
        execute: () => Effect.as(Brick.emitEvent(service.events.made, {}), {}),
      });
      service.listener({
        name: "stores",
        on: service.events.made,
        maxAttempts: 3,
        run: () => boom("listener"),
      });
    },
    [],
    { events: { dispatch: { timer: false, maxBackoffMs: 1 } } },
  );
  expect((await post("emit")).status).toBe(200);
  for (let round = 0; round < 3; round++) {
    await Bun.sleep(10);
    await app.events!.drain();
  }
  expect(given.of("boom listener").map(({ where }) => where!.attempt)).toEqual([
    1, 2, 3,
  ]);
});

class NoStack extends Error {
  constructor(private readonly secret: string) {
    super("no stack");
    Object.defineProperty(this, "stack", {
      get: () => {
        throw new Error(`field ${this.secret}`);
      },
    });
  }
}

/** An error whose own field throws when it is copied or printed. */
const badField = (card: string) =>
  Object.defineProperty(new Error("bad field"), "field", {
    enumerable: true,
    get: () => {
      throw new Error(`field ${card}`);
    },
  });

for (const sensitive of [false, true])
  it(`keeps the answer, and the text of a getter that throws, when an error cannot be read${sensitive ? ", in a Sensitive call" : ""}`, async () => {
    const card = "4242-secret-card";
    const given = tools();
    const cleanup = (error: Error) =>
      Effect.ensuring(
        Effect.fail(new Brick.Conflict({ message: "taken" })),
        Effect.die(error),
      );
    // No cleanup for `field`: Effect reads every field when it joins two causes, before Brick can.
    const cases = {
      stack: [409, () => cleanup(new NoStack(card))],
      nested: [
        409,
        () => cleanup(new Error("outer", { cause: new NoStack(card) })),
      ],
      field: [500, () => Effect.die(badField(card))],
    } as const;
    const { post } = await withEvents(given, (service) => {
      for (const [name, [, execute]] of Object.entries(cases))
        service.action({
          name,
          public: true,
          input: Schema.Struct({
            card: sensitive ? Brick.Sensitive(Schema.String) : Schema.String,
          }),
          output: Empty,
          execute,
        });
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [action, [status]] of Object.entries(cases)) {
        given.reports.length = 0;
        const answer = await post(action, { card });
        expect([action, answer.status]).toEqual([action, status]);
        expect(await answer.text()).not.toContain("4242");
        await Bun.sleep(5);
        expect([action, given.reports.map((r) => r.error.message)]).toEqual([
          action,
          ["An error that cannot be read"],
        ]);
      }
      expect(JSON.stringify(given.lines)).not.toContain("4242");
      expect(Bun.inspect(errors.mock.calls, { depth: 8 })).not.toContain(
        "4242",
      );
    } finally {
      errors.mockRestore();
    }
  });

it("reports a 5xx of a socket handler whose client left, and both failures of a raw socket's error hook", async () => {
  const given = tools();
  const name = `after${++made}`;
  const service = Brick.Service(name);
  socket(service, {
    name: "live",
    public: true,
    input: { hit: Schema.Null },
    output: { pong: Schema.Null },
    handlers: {
      hit: () =>
        Effect.andThen(
          Effect.sleep("60 millis"),
          Effect.ensuring(
            Effect.fail(
              new Brick.InternalServerError({ message: "boom late" }),
            ),
            boom("late cleanup"),
          ),
        ),
    },
  } as never);
  rawSocket(service, {
    name: "bytes",
    public: true,
    message: () => boom("bytes"),
    error: () => boom("error hook"),
  });
  const app = track(
    Brick.App({ services: [service], docs: false, layer: given.layer }),
  );
  const { port } = app.listen(0);
  const live = new WebSocket(
    `ws://localhost:${port}/api/${name}/live`,
    "brick.v1",
  );
  live.onopen = () => {
    live.send(JSON.stringify({ event: "hit", data: null }));
    setTimeout(() => live.close(), 20);
  };
  const raw = new WebSocket(`ws://localhost:${port}/api/${name}/bytes`);
  raw.onopen = () => raw.send("x");
  await waitFor(() => given.reports.length >= 4);
  await Bun.sleep(30);
  expect(given.reports.map(({ error }) => error.message).toSorted()).toEqual([
    "boom bytes",
    "boom error hook",
    "boom late",
    "boom late cleanup",
  ]);
});

it("reports every try of ordinary listeners while a tool emits events of its own", async () => {
  const given = tools();
  const tries: Record<string, number> = { order: 0, later: 0, alert: 0 };
  let app: Brick.App | undefined;
  let service: any;
  const name = `crowd${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: { outbox: Brick.outboxTable("sqlite") },
  });
  service = Brick.Service(name, {
    database,
    events: { order: Empty, later: Empty, alert: Empty },
  });
  const fails = (event: string) => () =>
    Effect.suspend(() => {
      tries[event]!++;
      return boom(event);
    });
  service.listener({
    name: "order",
    on: service.events.order,
    maxAttempts: 1,
    run: fails("order"),
  });
  service.listener({
    name: "passes",
    on: service.events.order,
    run: () => Brick.emitEvent(service.events.later, {}),
  });
  service.listener({
    name: "later",
    on: service.events.later,
    maxAttempts: 1,
    run: fails("later"),
  });
  service.listener({
    name: "alert",
    on: service.events.alert,
    maxAttempts: 1,
    run: fails("alert"),
  });
  app = track(
    Brick.App({
      services: [service],
      docs: false,
      events: { dispatch: { intervalMs: 10 } } as never,
      layer: Layer.mergeAll(
        Layer.effectDiscard(Brick.syncSchema(database)).pipe(
          Layer.provide(database.layer),
        ),
        Brick.reportFailures(
          (failure) => void given.reports.push(failure),
          () =>
            app!.runPromise(Brick.emitEvent(service.events.alert, {}) as never),
        ),
      ) as Layer.Layer<never, any, never>,
    }) as unknown as Brick.App,
  );
  await app.start();
  await app.events!.start();
  for (let at = 0; at < 60; at++) {
    await app.runPromise(Brick.emitEvent(service.events.order, {}) as never);
    await Bun.sleep(2);
  }
  await waitFor(
    () => tries.order === 60 && tries.later === 60 && tries.alert === 120,
    15_000,
  );
  await Bun.sleep(50);
  expect(given.of("boom order")).toHaveLength(60);
  expect(given.of("boom later")).toHaveLength(60);
  expect(given.of("boom alert")).toHaveLength(0);
}, 20_000);

it("answers a bulk item whose error has a mark of ErrorReporter as a getter", async () => {
  class Muted extends Brick.Conflict {
    get [ErrorReporter.ignore]() {
      return true;
    }
  }
  const name = `getter${++made}`;
  const database = Brick.Database(name, {
    sqlite: ":memory:",
    tables: { items },
  });
  const service = Brick.Service(name, { database });
  Brick.crud(service, {
    name: "item",
    table: items,
    access: "public",
    operations: { bulkCreate: true },
    fields: { id: { read: true, create: true } },
    hooks: { beforeCreate: () => Effect.fail(new Muted({ message: "taken" })) },
  } as never);
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      layer: Layer.effectDiscard(Brick.syncSchema(database)).pipe(
        Layer.provide(database.layer),
      ),
    }),
  );
  const answer = await app.fetch(`http://x/api/${name}/item/bulk-create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [{ id: "one" }] }),
  });
  expect(answer.status).toBe(409);
});

it("keeps to the log level of a hosted app's layer over the one of its host", async () => {
  const given = tools();
  const app = Brick.App({
    services: [],
    docs: false,
    layer: Layer.mergeAll(
      given.layer,
      Layer.succeed(References.MinimumLogLevel, "None"),
      // After the layer is built, whose level it cannot know before.
      Brick.background("late", Effect.delay(boom("late"), "40 millis")),
    ),
  });
  const { handler, dispose } = HttpRouter.toWebHandler(
    Brick.layer(app).pipe(
      Layer.provide(HttpServer.layerServices),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, "Info")),
    ),
    { disableLogger: true },
  );
  await handler(new Request("http://x/none"));
  await waitFor(() => given.of("boom late").length > 0);
  expect(given.logged("boom late")).toEqual([]);
  await dispose();
});
