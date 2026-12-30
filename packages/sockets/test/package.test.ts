// The package beside core: what an app without it carries, what two copies of it do, and what the old methods say.
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Config, ConfigProvider, Context, Effect, Schema } from "effect";
import * as Brick from "../../core/src";
import { needsOf, socketsOf } from "../../core/src/host";
import { settleOf } from "../../core/src/socket-host";
import { track } from "../../core/test/helpers";
import {
  closed,
  message,
  openSocket,
  upgradeStatus,
  waitFor,
} from "../../core/test/socket-helpers";
import {
  localBroker,
  rawSocket,
  redisBroker,
  socket,
  type SocketBroker,
} from "../src";

// In this folder, so a copy and a bundle resolve core as the tests do.
const dir = mkdtempSync(join(import.meta.dir, ".package-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const silent = { requestLogging: false, docs: false } as const;
const chat = {
  name: "live",
  input: { say: Schema.String },
  output: { said: Schema.String },
  allowMissingOrigin: true,
} as const;

/** A copy of core's source, and one of this package that is installed on it. */
async function copies() {
  const at = mkdtempSync(join(dir, "copy-"));
  const noConfig = (file: string) => !file.endsWith("tsconfig.json");
  cpSync(join(import.meta.dir, "../../core/src"), join(at, "core"), {
    recursive: true,
    filter: noConfig,
  });
  const src = join(at, "sockets");
  cpSync(join(import.meta.dir, "../src"), src, {
    recursive: true,
    filter: noConfig,
  });
  for (const name of readdirSync(src))
    writeFileSync(
      join(src, name),
      readFileSync(join(src, name), "utf8")
        .replaceAll('"@brickkit/core/part"', '"../core/part-entry"')
        .replaceAll('"@brickkit/core"', '"../core"'),
    );
  return {
    core: (await import(join(at, "core/index.ts"))) as typeof Brick,
    sockets: (await import(join(src, "index.ts"))) as typeof import("../src"),
  };
}

const listen = (app: { listen(port: number): { port?: number | undefined } }) =>
  `http://localhost:${app.listen(0).port}`;

async function inputsOf(source: string) {
  const entry = join(dir, "app.ts");
  writeFileSync(entry, source);
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    metafile: true,
    external: ["@effect/sql-*", "drizzle-orm/effect-*"],
  });
  // Relative to the folder the tests run in.
  return Object.keys(built.metafile!.inputs).map((file) => resolve(file));
}

describe("an app without the package", () => {
  it("has none of it in its bundle", async () => {
    const without = await inputsOf(
      `import * as Brick from "@brickkit/core";
       export default Brick.App({ services: [Brick.Service("a")] });`,
    );
    expect(
      without.filter((file) => /sockets\/(src|dist)\//.test(file)),
    ).toEqual([]);
    expect(without.filter((file) => file.includes("core/src/"))).not.toEqual(
      [],
    );
    const withThem = await inputsOf(
      `import * as Brick from "@brickkit/core";
       import { socket } from "@brickkit/sockets";
       socket(Brick.Service("a"), { name: "a", input: {}, output: {}, handlers: {} });`,
    );
    expect(
      withThem.filter((file) => file.includes("sockets/src/")),
    ).not.toEqual([]);
    expect(withThem.filter((file) => file.includes("core/dist/"))).toEqual([]);
  });

  it("answers as an app without sockets did", async () => {
    const app = track(Brick.App({ services: [Brick.Service("a")], ...silent }));
    expect(app.rawSockets()).toEqual({ draining: false, live: 0, routes: [] });
    await app.drain();
    expect(app.rawSockets()).toEqual({ draining: true, live: 0, routes: [] });
    const needs = needsOf(app);
    expect([needs.sockets, needs.localBroker, needs.redisBroker]).toEqual([
      false,
      false,
      false,
    ]);
    expect(socketsOf(app)).toBeUndefined();
    expect(app.definition.sockets).toEqual([]);
    expect(app.clientContract().sockets).toEqual([]);
  });

  it("keeps the app's broker for a socket that another app serves, and closes it", async () => {
    const service = Brick.Service("chat");
    const live = socket(service, {
      ...chat,
      handlers: { say: () => Effect.void },
    });
    const sent: string[] = [];
    let closes = 0;
    const broker: SocketBroker = {
      publish: (published) => void sent.push(published.topic),
      subscribe: () => () => {},
      close: () => void closes++,
    };
    // A worker: no service of it declares a socket.
    const app = track(
      Brick.App({ services: [], sockets: { broker }, ...silent }),
    );
    await app.runPromise(live.emit("doc:1", "said", "hi"));
    expect(sent).toEqual(["chat.live:doc:1"]);
    await app.stop();
    expect(closes).toBe(1);
    expect(() =>
      Brick.App({ services: [], sockets: { secret: "" }, ...silent }),
    ).toThrow("Brick: sockets.secret can't be empty");
  });
});

describe("two copies", () => {
  class Actor extends Context.Service<Actor, { id: string }>()(
    "test/sockets/Actor",
  ) {}

  /** A typed and a raw socket of `declare`, on `service`, served and called. */
  async function serves(
    Core: typeof Brick,
    declare: typeof import("../src"),
    declaring: typeof Brick = Core,
  ) {
    const service = declaring.Service("chat", {
      middleware: [
        declaring.Middleware({
          provides: Actor,
          resolve: ({ request }) =>
            request.headers.get("authorization") === "Bearer ok"
              ? Effect.succeed({ id: "u" })
              : Effect.fail(new declaring.Unauthorized({ message: "no" })),
        }),
      ],
    });
    declare.socket(service, {
      ...chat,
      rooms: () => Effect.succeed(["doc:1"]),
      handlers: {
        say: function* ({ input, socket }) {
          if (input === "deny") return yield* new declare.SocketDenied({});
          if (input === "fail")
            return yield* new declaring.NotFound({ message: "gone" });
          yield* socket.emit("doc:1", "said", (yield* Actor).id + input);
        },
      },
    });
    declare.rawSocket(service, {
      name: "raw",
      public: true,
      message: ({ data, socket }) => socket.send(data),
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const app = track(Core.App({ services: [service], ...silent }));
    const url = listen(app);
    warn.mockRestore();
    expect(await upgradeStatus(`${url}/api/chat/live`)).toBe(403);
    const ws = await openSocket(`${url}/api/chat/live`, {
      authorization: "Bearer ok",
    });
    const next = (input: string) => {
      const heard = message(ws);
      ws.send(JSON.stringify({ event: "say", data: input }));
      return heard;
    };
    expect(await next("!")).toEqual({ event: "said", data: "u!" });
    // The serving copy answers errors, and knows only its own: as before the move.
    if (declaring === Core)
      expect(await next("fail")).toMatchObject({
        event: "$error",
        data: { code: "NOT_FOUND", status: 404 },
      });
    const raw = await openSocket(`${url}/api/chat/raw`);
    const echoed = new Promise((done) => (raw.onmessage = (e) => done(e.data)));
    raw.send("hello");
    expect(await echoed).toBe("hello");
    const gone = closed(ws);
    ws.send(JSON.stringify({ event: "say", data: "deny" }));
    expect(await gone).toBe(1008);
    raw.close();
  }

  it("serves the sockets of a package that is installed on another copy of core", async () => {
    const other = await copies();
    expect(other.core.Service).not.toBe(Brick.Service);
    await serves(Brick, other.sockets);
  });

  it("answers as its own for a service that another copy of core made", async () => {
    const other = await copies();
    await serves(Brick, await import("../src"), other.core);
  });

  it("takes the refusal that another copy of the package made", async () => {
    const other = await copies();
    const service = Brick.Service("chat");
    socket(service, {
      ...chat,
      handlers: {
        say: () => Effect.fail(new other.sockets.SocketDenied({})) as never,
      },
    });
    const app = track(Brick.App({ services: [service], ...silent }));
    const ws = await openSocket(`${listen(app)}/api/chat/live`);
    const gone = closed(ws);
    ws.send(JSON.stringify({ event: "say", data: "x" }));
    expect(await gone).toBe(1008);
  });

  it("tells the brokers of another copy apart, and reads the address of its redisBroker()", async () => {
    const other = await copies();
    const service = Brick.Service("chat");
    socket(service, { ...chat, handlers: { say: () => Effect.void } });
    const app = (broker: SocketBroker) =>
      track(
        Brick.App({
          services: [service],
          sockets: { broker, secret: "s".repeat(32) },
          layer: ConfigProvider.layer(ConfigProvider.fromUnknown({})),
          ...silent,
        }),
      );
    const local = needsOf(app(other.sockets.localBroker()));
    expect([local.localBroker, local.redisBroker]).toEqual([true, false]);
    // A copy of a broker, spread into another object, is not one that stays in its process.
    const wrapped = needsOf(app({ ...localBroker() }));
    expect(wrapped.localBroker).toBe(false);
    for (const make of [redisBroker, other.sockets.redisBroker]) {
      const needs = needsOf(
        app(make({ url: Config.Redacted("NO_BROKER_URL") })),
      );
      expect([needs.localBroker, needs.redisBroker]).toEqual([false, true]);
      expect(needs.configs.length).toBeGreaterThan(0);
    }
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    await expect(
      app(
        other.sockets.redisBroker({ url: Config.Redacted("NO_BROKER_URL") }),
      ).start(),
    ).rejects.toThrow("NO_BROKER_URL");
    warn.mockRestore();
    error.mockRestore();
  });

  it("emits in the running app from a handle that another copy of the package made", async () => {
    const other = await copies();
    const service = Brick.Service("chat");
    const live = other.sockets.socket(service, {
      ...chat,
      rooms: () => Effect.succeed(["doc:1"]),
      handlers: { say: () => Effect.void },
    });
    // The part is that of the first copy that declared.
    socket(service, {
      ...chat,
      name: "beside",
      handlers: { say: () => Effect.void },
    });
    const app = track(Brick.App({ services: [service], ...silent }));
    const ws = await openSocket(`${listen(app)}/api/chat/live`);
    const heard: unknown[] = [];
    ws.onmessage = ({ data }) => heard.push(JSON.parse(String(data)));
    await Bun.sleep(20);
    await app.runPromise(live.emit("doc:1", "said", "hi"));
    await waitFor(() => heard.length === 1);
    expect(heard).toEqual([{ event: "said", data: "hi" }]);
  });
});

it("says which package has `service.socket` and `service.rawSocket` now", () => {
  const service = Brick.Service("orders") as any;
  expect(() => service.socket({ name: "a" })).toThrow(
    'Service "orders": `service.socket` is gone. Install @brickkit/sockets (`bun add @brickkit/sockets`), and declare it with `socket(service, { name, input, output, handlers })`.',
  );
  expect(() => service.rawSocket({ name: "a" })).toThrow(
    'Service "orders": `service.rawSocket` is gone. Install @brickkit/sockets (`bun add @brickkit/sockets`), and declare it with `rawSocket(service, { name, message })`.',
  );
});

it("refuses a typed and a raw socket of one name", () => {
  const typed = { ...chat, handlers: { say: () => Effect.void } };
  const raw = { name: "live", message: () => Effect.void };
  const first = Brick.Service("first");
  socket(first, typed);
  expect(() => rawSocket(first, raw)).toThrow(
    'Brick: duplicate socket "live" in service "first"',
  );
  expect(() => socket(first, typed)).toThrow(
    'Brick: duplicate socket "live" in service "first"',
  );
  const second = Brick.Service("second");
  rawSocket(second, raw);
  expect(() => socket(second, typed)).toThrow(
    'Brick: duplicate socket "live" in service "second"',
  );
});

it("says that a value that is no service cannot have a socket", () => {
  expect(() =>
    rawSocket({ name: "orders" } as any, {
      name: "feed",
      message: () => Effect.void,
    }),
  ).toThrow(
    'Brick: the socket "feed" cannot be declared: what it was given is not a service of this release of @brickkit/core.',
  );
});

it("goes with a plugin that fails after it declared it", () => {
  const service = Brick.Service("orders");
  const declare = (on: Brick.AnyService) => {
    socket(on, { ...chat, handlers: { say: () => Effect.void } });
    rawSocket(on, { name: "raw", message: () => Effect.void });
  };
  const broken = Brick.ServicePlugin({
    name: "broken",
    setup: ({ service }) => {
      declare(service);
      throw new Error("broken");
    },
  });
  expect(() => service.use(broken)).toThrow("broken");
  const app = track(Brick.App({ services: [service], ...silent }));
  expect(app.definition.sockets).toEqual([]);
  expect(app.rawSockets().routes).toEqual([]);
  // Their names are free again.
  expect(() => declare(service)).not.toThrow();
});

it("takes only what localBroker() and redisBroker() made for one of them", () => {
  const needs = (broker: Brick.SocketsOptions["broker"]) => {
    const service = Brick.Service(`marks${++marks}`);
    socket(service, { name: "live", input: {}, output: {}, handlers: {} });
    const { localBroker: local, redisBroker: redis } = needsOf(
      Brick.App({ services: [service], sockets: { broker }, docs: false }),
    );
    return { local, redis };
  };
  const neither = { local: false, redis: false };
  const redis = redisBroker({ url: "redis://localhost:1" });
  expect(needs(localBroker())).toEqual({ local: true, redis: false });
  expect(needs(Object.freeze(localBroker()))).toEqual({
    local: true,
    redis: false,
  });
  expect(needs(redis)).toEqual({ local: false, redis: true });
  for (const made of [localBroker(), redis]) {
    expect(needs(Object.assign(Object.create(made), {}))).toEqual(neither);
    expect(needs(new Proxy(made, {}))).toEqual(neither);
    expect(needs({ ...made })).toEqual(neither);
  }
});
let marks = 0;

it("gives a broker that is built on one of redisBroker() the address from the Config", () => {
  const made = redisBroker({ url: Config.String("BROKER_URL") });
  expect(settleOf(made)).toBeDefined();
  expect(settleOf(Object.create(made))).toBe(settleOf(made)!);
  expect(settleOf(new Proxy(made, {}))).toBe(settleOf(made)!);
});
