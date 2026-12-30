import { describe, expect, it } from "bun:test";
import { Config, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as Brick from "../src";
import { files, s3 } from "../../files/src";
import {
  needsOf,
  socketsOf,
  withOptions,
  type HostSocket,
  type HostSocketServer,
} from "../src/host";
import { waitFor } from "./events-helpers";
import { hostSuite } from "./host-suite";
import { workflowEngine } from "../../workflows/src";
import { webhook } from "../../webhooks/src";
import { localBroker, redisBroker, socket } from "../../sockets/src";

describe("a host's queue and cron, on SQLite", () =>
  hostSuite(
    "sqlite",
    (tables) => Brick.Database("host", { sqlite: ":memory:", tables }) as never,
  ));

describe("needsOf", () => {
  const plain = {
    sockets: false,
    storage: false,
    listeners: [],
    schedules: [],
  };

  it("lists what a platform has to give the app, and only that", () => {
    const token = Config.Redacted("HOST_TOKEN");
    const needed = files("needs");
    const service = Brick.Service("host_needs", {
      config: { token },
      uses: [needed, files("own", { driver: s3({ local: "x" }) })],
      database: Brick.Database("placed", { engine: "postgres", tables: {} }),
    });
    const app = Brick.App({ services: [service] });
    const needs = needsOf(app);
    expect(needs).toMatchObject(plain);
    expect(needs.configs).toEqual([token]);
    expect(needs.files.map(({ name }) => name)).toEqual(["needs"]);
    expect(needs.databases.map(({ name }) => name)).toEqual(["placed"]);
  });

  it("lists the configs of the app itself, also after its options change", () => {
    const token = Config.Redacted("HOST_TOKEN");
    const resendKey = Config.Redacted("RESEND_KEY");
    const services = [Brick.Service("host_configs", { config: { token } })];
    const app = Brick.App({ services, config: { resendKey } });
    const configs = [token, resendKey];
    expect(needsOf(app).configs).toEqual(configs);
    expect(
      needsOf(withOptions(app, (options) => ({ ...options, prefix: "/v2" })))
        .configs,
    ).toEqual(configs);
    expect(needsOf(Brick.App({ services })).configs).toEqual([token]);
  });

  it("asks for storage for a limit or a webhook, unless there is one", () => {
    const limit = { per: "ip", max: 1, windowMs: 1000 } as const;
    const storage = Brick.Storage({ driver: Brick.memory() });
    const limited = Brick.Service("host_limited");
    limited.action({
      name: "a",
      rateLimit: limit,
      execute: () => Effect.void,
    });
    const own = Brick.Service("host_limited_own", { storage });
    own.action({ name: "a", rateLimit: limit, execute: () => Effect.void });
    const paced = Brick.Service("host_paced");
    paced.listener({
      name: "paced",
      on: "x",
      rateLimit: { max: 1, windowMs: 1000 },
      run: () => Effect.void,
    });
    const hooks = (name: string, replay: false | undefined) => {
      const service = Brick.Service(name);
      webhook(service, {
        name: "hook",
        verify: () => Effect.void,
        input: Schema.Struct({ id: Schema.String }),
        ...(replay === false
          ? { replay }
          : { eventId: ({ input }: any) => Effect.succeed(input.id) }),
        execute: () => Effect.void,
      } as never);
      return service;
    };
    const asks = (options: Parameters<typeof Brick.App>[0]) =>
      needsOf(Brick.App(options)).storage;
    expect(asks({ services: [limited] })).toBe(true);
    expect(asks({ services: [limited], storage })).toBe(false);
    expect(asks({ services: [own] })).toBe(false);
    expect(asks({ services: [paced] })).toBe(true);
    expect(asks({ services: [hooks("host_hook", undefined)] })).toBe(true);
    expect(asks({ services: [hooks("host_hook_all", false)] })).toBe(false);
    expect(
      asks({
        services: [],
        endpoints: [
          {
            method: "GET",
            path: "/limited",
            rateLimit: limit,
            handler: () => Effect.succeed("ok"),
          },
        ],
      }),
    ).toBe(true);
  });
});

describe("withOptions", () => {
  it("changes the options of an app and leaves the app as it was", () => {
    const app = Brick.App({ services: [], prefix: "/a" });
    const changed = withOptions(app, (options) => ({
      ...options,
      prefix: "/b",
    }));
    expect([app.definition.prefix, changed.definition.prefix]).toEqual([
      "/a",
      "/b",
    ]);
  });
});

describe("socketsOf", () => {
  /** The smallest server that is not Bun's. */
  const serve = (sockets: NonNullable<ReturnType<typeof socketsOf>>) => {
    const topics = new Map<string, Set<HostSocket>>();
    const connect = async (path: string) => {
      const frames: string[] = [];
      let socket!: HostSocket;
      const request = new Request(`http://host${path}`, {
        headers: { upgrade: "websocket" },
      });
      expect(sockets.matches(request)).toBe(true);
      const refused = await sockets.upgrade(request, {
        publish: (topic, frame) => {
          for (const each of topics.get(topic) ?? []) each.send(frame);
        },
        upgrade: (_, { data }) => {
          const mine = new Set<string>();
          socket = {
            data,
            readyState: 1,
            send: (frame) => frames.push(String(frame)),
            close: () => {},
            subscribe: (topic) => {
              mine.add(topic);
              topics.set(topic, (topics.get(topic) ?? new Set()).add(socket));
            },
            unsubscribe: (topic) => {
              mine.delete(topic);
              topics.get(topic)?.delete(socket);
            },
            isSubscribed: (topic) => mine.has(topic),
          };
          return true;
        },
      });
      expect(refused).toBeUndefined();
      await sockets.open(socket);
      return { frames, socket };
    };
    return connect;
  };

  it("serves the app's sockets on a server that is not Bun's", async () => {
    const service = Brick.Service("host_live");
    const live = socket(service, {
      name: "live",
      allowMissingOrigin: true,
      rooms: () => Effect.succeed(["room:all"]),
      input: { say: Schema.String },
      output: { said: Schema.String },
      handlers: {
        say: ({ input }): Effect.Effect<void> =>
          live.emit("room:all", "said", input),
      },
    });
    const app = Brick.App({ services: [service], requestLogging: false });
    expect(needsOf(app).sockets).toBe(true);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { app: running } = yield* Brick.RunningApp;
          const sockets = socketsOf(running)!;
          const connect = serve(sockets);
          const one = yield* Effect.promise(() =>
            connect("/api/host_live/live"),
          );
          const two = yield* Effect.promise(() =>
            connect("/api/host_live/live"),
          );
          yield* Effect.promise(() =>
            running.runPromise(live.emit("room:all", "said", "hi")),
          );
          sockets.message(
            one.socket,
            JSON.stringify({ event: "say", data: "from one" }),
          );
          yield* Effect.promise(() => waitFor(() => two.frames.length === 2));
          for (const { frames } of [one, two])
            expect(frames.map((frame) => JSON.parse(frame).data)).toEqual([
              "hi",
              "from one",
            ]);
        }),
      ).pipe(
        Effect.provide(
          Brick.layer(app).pipe(
            Layer.provideMerge(HttpRouter.layer),
            Layer.provide(HttpServer.layerServices),
          ),
        ),
      ) as Effect.Effect<void>,
    );
  });

  it("has the server accept a refused connection and close it with the reason", async () => {
    const service = Brick.Service("host_refused");
    socket(service, {
      name: "live",
      input: {},
      output: {},
      guard: () => Effect.fail(new Brick.Forbidden({ message: "Banned" })),
      open: () => Effect.die(new Error("opened")),
      handlers: {},
    });
    const app = Brick.App({ services: [service], requestLogging: false });
    const upgrade = (protocol?: string) =>
      Effect.gen(function* () {
        const { app: running } = yield* Brick.RunningApp;
        const sockets = socketsOf(running)!;
        const closed: unknown[] = [];
        let accepted: Parameters<HostSocketServer["upgrade"]>[1] | undefined;
        const answer = yield* Effect.promise(() =>
          sockets.upgrade(
            new Request("http://host/api/host_refused/live", {
              headers: {
                upgrade: "websocket",
                ...(protocol && { "sec-websocket-protocol": protocol }),
              },
            }),
            { publish: () => {}, upgrade: (_, data) => !!(accepted = data) },
          ),
        );
        if (!accepted) return { status: answer?.status };
        const socket = {
          data: accepted.data,
          readyState: 1,
          close: (...reason: unknown[]) => void closed.push(reason),
        } as unknown as HostSocket;
        yield* Effect.promise(async () => sockets.open(socket));
        sockets.message(socket, JSON.stringify({ event: "x", data: 1 }));
        sockets.close(socket, 1006, "");
        const { headers, refusal } = accepted;
        return { answer, headers, refusal, closed };
      });
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.all([upgrade("brick.v1"), upgrade("brick.v1, brick.refused")]),
      ).pipe(
        Effect.provide(
          Brick.layer(app).pipe(
            Layer.provideMerge(HttpRouter.layer),
            Layer.provide(HttpServer.layerServices),
          ),
        ),
      ),
    );
    expect(seen).toEqual([
      { status: 403 },
      {
        answer: undefined,
        headers: { "Sec-WebSocket-Protocol": "brick.refused" },
        refusal: { code: 4403, reason: "FORBIDDEN" },
        closed: [[4403, "FORBIDDEN"]],
      },
    ]);
  });

  it("makes an emit wait for a broker that answers later, so emits keep their order", async () => {
    const sent: string[] = [];
    const service = Brick.Service("host_order");
    const live = socket(service, {
      name: "live",
      input: {},
      output: { n: Schema.Number },
      handlers: {},
    });
    const app = Brick.App({
      services: [service],
      sockets: {
        broker: {
          publish: async (message) => {
            await Bun.sleep(sent.length ? 0 : 5);
            sent.push((message as { frame: string }).frame);
          },
          subscribe: () => () => {},
        },
      },
    });
    await app.runPromise(
      Effect.andThen(live.emit("room:a", "n", 1), live.emit("room:a", "n", 2)),
    );
    expect(sent.map((frame) => JSON.parse(frame).data)).toEqual([1, 2]);
    await app.stop();
  });
});

describe("needsOf, for a host check", () => {
  const limit = { per: "ip" as const, max: 1, windowMs: 1000 };
  const storage = () => Brick.Storage({ driver: Brick.memory() });
  const limited = () => {
    const service = Brick.Service("limited");
    service.action({
      name: "go",
      public: true,
      method: "GET",
      path: "/go",
      rateLimit: [limit],
      execute: () => Effect.void,
    });
    return service;
  };

  const chat = () => {
    const service = Brick.Service("chat");
    socket(service, {
      name: "live",
      path: "/live",
      public: true,
      client: {},
      server: {},
    } as never);
    return service;
  };

  it("counts the rate limit of a tool without http", () => {
    const service = Brick.Service("bot");
    service.tool({
      name: "ask",
      description: "Ask",
      public: true,
      rateLimit: [limit],
      input: Schema.Struct({}),
      execute: () => Effect.void,
    } as never);
    const of = (options: object) =>
      needsOf(Brick.App({ services: [service], ...options }));
    expect(of({}).storage).toBe(true);
    expect(of({ storage: storage() }).memoryStorage).toBe(true);
  });

  it("keeps a listener's counter apart from those of requests", () => {
    const service = Brick.Service("mail", {
      events: { sent: Schema.Struct({}) },
      database: Brick.Database("mail", {
        sqlite: ":memory:",
        tables: { outbox: Brick.outboxTable("sqlite") },
      }),
    });
    service.listener({
      name: "send",
      on: "mail.sent",
      rateLimit: { max: 1, windowMs: 1000 },
      run: () => Effect.void,
    });
    const needs = needsOf(
      Brick.App({ services: [service], storage: storage() }),
    );
    expect(needs.memoryStorage).toBe(false);
    expect(needs.memoryListeners).toBe(true);
    expect(needs.memoryValues).toBe(false);
    expect(needsOf(Brick.App({ services: [service] })).storage).toBe(true);
  });

  it("tells a memory() that only holds the app's own values", () => {
    const needs = needsOf(Brick.App({ services: [], storage: storage() }));
    expect(needs.memoryValues).toBe(true);
    expect(needs.memoryStorage).toBe(false);
    expect(
      needsOf(Brick.App({ services: [limited()], storage: storage() }))
        .memoryValues,
    ).toBe(false);
  });

  it("tells redis() and redisBroker()", () => {
    const needs = needsOf(
      Brick.App({
        services: [chat()],
        storage: Brick.Storage({ driver: Brick.redis() }),
        sockets: { broker: redisBroker(), secret: "s".repeat(32) },
      }),
    );
    expect(needs.redisStorage).toBe(true);
    expect(needs.redisBroker).toBe(true);
    expect(needs.memoryValues).toBe(false);
    const none = needsOf(Brick.App({ services: [] }));
    expect([none.redisStorage, none.redisBroker]).toEqual([false, false]);
  });

  it("counts an explicit localBroker() as local", () => {
    const service = chat();
    const local = (sockets?: object) =>
      needsOf(Brick.App({ services: [service], sockets } as never)).localBroker;
    expect(local()).toBe(true);
    expect(local({ broker: localBroker() })).toBe(true);
    expect(local({ broker: redisBroker(), secret: "s".repeat(32) })).toBe(
      false,
    );
  });

  it("tells the databases that open their own connection", () => {
    const service = (name: string, config: object) =>
      Brick.Service(name, {
        database: Brick.Database(name, { tables: {}, ...config } as never),
      });
    const needs = needsOf(
      Brick.App({
        services: [
          service("file", { sqlite: "./a.db" }),
          service("ram", { sqlite: ":memory:" }),
          service("url", { postgres: "postgres://localhost/a" }),
          service("hosted", { engine: "postgres" }),
        ],
      }),
    );
    expect(needs.sqliteFiles).toEqual(["file"]);
    expect(needs.ownConnections).toEqual(["ram", "url"]);
  });

  it("tells a SQLite file that only a workflow engine uses", () => {
    const database = Brick.Database("flows", {
      sqlite: "./flows.db",
      tables: {},
    });
    const layer = workflowEngine(database);
    expect(
      needsOf(Brick.App({ services: [], layer: layer as never })).sqliteFiles,
    ).toContain("flows");
  });
});
