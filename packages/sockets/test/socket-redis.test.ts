import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Config, Context, Effect, Schema } from "effect";
import * as Brick from "../../core/src";
import { heapStats } from "bun:jsc";
import { connection, reconnectDelay } from "../src/socket-redis";
import { redisReachable, requireService, track } from "../../core/test/helpers";
import { createBrickClient } from "../../core/src/client";
import {
  chatContract,
  openSocket,
  run,
  start,
  waitFor,
} from "../../core/test/socket-helpers";
import { replayScenario } from "./socket-replay";
import { SocketBroker, redisBroker, socket as declareSocket } from "../src";

const url = requireService("REDIS_URL", "redis broker");
if (url && !(await redisReachable(url)))
  throw new Error(`REDIS_URL is set, but no Redis answers at ${url}`);

const open: SocketBroker[] = [];
/** A broker that is closed after the current test. One left open reconnects into a later test, as these drop every connection. */
const connected = (address: Brick.Setting = url!) => {
  const broker = redisBroker({ url: address });
  open.push(broker);
  return broker;
};
// `track` does not do it: its hook runs only for the first file that imports it when all run in one process.
afterEach(() => {
  for (const broker of open.splice(0)) broker.close!();
});

class Actor extends Context.Service<Actor, { id: string }>()(
  "test/socket-redis/Actor",
) {}
const Caller = Brick.Middleware({
  provides: Actor,
  resolve: ({ request }) =>
    Effect.succeed({ id: request.headers.get("x-user") ?? "" }),
});

/** One app with its own broker, as a separate process would have. */
function process_(address: Brick.Setting = url!) {
  const service = Brick.Service("chat", { middleware: [Caller] });
  const live = declareSocket(service, {
    name: "live",
    input: {},
    output: { message: Schema.String },
    allowMissingOrigin: true,
    rooms: function* () {
      return [`user:${(yield* Actor).id}`];
    },
    join: () => Effect.succeed(true),
    handlers: {},
  });
  const app = track(
    Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      sockets: { broker: connected(address) },
    }),
  );
  const port = app.listen(0).port;
  return { live, url: `ws://localhost:${port}/api/chat/live` };
}
async function connect(address: string, user: string) {
  const ws = await openSocket(address, { "x-user": user });
  const received: unknown[] = [];
  ws.addEventListener("message", ({ data }) =>
    received.push(JSON.parse(String(data))),
  );
  return { ws, received };
}

describe.skipIf(!url)("redis broker", () => {
  it("delivers emits and kicks from one app to clients of another, once each", async () => {
    const a = process_();
    const b = process_(Config.succeed(url!));
    const near = await connect(a.url, "a");
    const far = await connect(b.url, "b");
    const room = `doc:${crypto.randomUUID()}`;
    for (const { ws } of [near, far])
      ws.send(JSON.stringify({ event: "$join", data: { room } }));
    await waitFor(() => near.received.length + far.received.length === 2);
    await run(a.live.emit(room, "message", "hello"));
    await waitFor(() => near.received.length + far.received.length === 4);
    // Asserts each client gets it once: give a duplicate time to arrive.
    await Bun.sleep(50);
    for (const { received } of [near, far])
      expect(received).toEqual([
        { event: "$join", data: { room, ok: true } },
        { event: "message", data: "hello" },
      ]);

    await run(a.live.kick(room, { also: "user:b", reason: "gone" }));
    await waitFor(() => far.received.length === 3);
    expect(far.received[2]).toEqual({
      event: "$left",
      data: { room, reason: "gone" },
    });
    await run(b.live.emit(room, "message", "after kick"));
    await waitFor(() => near.received.length === 3);
    // Asserts the kicked client gets nothing more: give a stray emit time to arrive.
    await Bun.sleep(50);
    expect(near.received[2]).toEqual({ event: "message", data: "after kick" });
    expect(far.received).toHaveLength(3);
  });

  it("resubscribes the rooms it holds after Redis drops the connection", async () => {
    const a = process_();
    const user = `user-${crypto.randomUUID()}`;
    const client = await connect(a.url, user);
    // Emits until one arrives: the subscription settles at an unknown time.
    for (let i = 0; i < 40 && !client.received.length; i++) {
      await run(a.live.emit(`user:${user}`, "message", "before"));
      await Bun.sleep(25);
    }
    expect(client.received).not.toHaveLength(0);
    const admin = new Bun.RedisClient(url!);
    try {
      expect(
        await admin.send("CLIENT", ["KILL", "TYPE", "pubsub"]),
      ).toBeGreaterThan(0);
    } finally {
      admin.close();
    }
    const back = { event: "message", data: "back" };
    // Likewise after the drop, while the broker reconnects and resubscribes.
    for (
      let i = 0;
      i < 40 && !Bun.deepEquals(client.received.at(-1), back);
      i++
    ) {
      await run(a.live.emit(`user:${user}`, "message", "back"));
      await Bun.sleep(100);
    }
    expect(client.received.at(-1)).toEqual(back);
  });

  it("replays missed emits from the Redis stream", () =>
    replayScenario(connected()));

  it("publishes the emits of every process in the order it keeps them", async () => {
    const topic = `room-${crypto.randomUUID()}`;
    const replay = { keep: 10_000, maxAgeMs: 60_000 };
    const brokers = [1, 2, 3].map(() => connected());
    const [reader, ...writers] = brokers;
    const seqs: string[] = [];
    reader!.subscribe(
      topic,
      (message) => void (message.type === "emit" && seqs.push(message.seq!)),
      replay,
    );
    await reader!.ready!(topic);
    await Promise.all(writers.map((writer) => writer.head!(topic)));
    for (let n = 0; n < 200; n++) {
      for (const writer of writers)
        writer.publish({ type: "emit", topic, frame: String(n) }, replay);
      // Gives each its turn, so their commands meet in Redis.
      await Bun.sleep(0);
    }
    await waitFor(() => seqs.length === 400);
    const kept = await reader!.history!(topic, "0-0", {
      ...replay,
      maxAgeMs: Number.MAX_SAFE_INTEGER,
    });
    expect(seqs).toEqual(
      kept!.map((message) => (message as { seq: string }).seq),
    );
  });

  it("sends connected clients what they missed while Redis was away, or tells them there is a gap", async () => {
    const app = () => {
      const service = Brick.Service("chat");
      const live = declareSocket(service, {
        name: "live",
        input: {},
        output: { message: Schema.String },
        allowMissingOrigin: true,
        replay: { keep: 3, maxAgeMs: 60_000 },
        join: () => Effect.succeed(true),
        handlers: {},
      });
      const broker = connected();
      return {
        live,
        baseUrl: start({
          services: [service],
          prefix: "/api",
          sockets: { broker },
        }),
      };
    };
    const [near, far] = [app(), app()];
    const socket = createBrickClient({
      baseUrl: near!.baseUrl,
      contract: chatContract<{}>("/api/chat/live"),
    }).chat.live.connect();
    const got: string[] = [];
    const statuses: string[] = [];
    socket.on("message", (text) => got.push(text));
    socket.onGap((room) => got.push(`gap ${room.split(":")[0]}`));
    const [short, long] = ["short", "long"].map(
      (name) => `${name}:${crypto.randomUUID()}`,
    );
    const emit = (room: string, text: string) =>
      run(far!.live.emit(room, "message", text));
    const admin = new Bun.RedisClient(url!);
    try {
      await socket.ready;
      await socket.join(short!);
      await socket.join(long!);
      socket.onStatus((status) => statuses.push(status));
      await emit(short!, "s1");
      await emit(long!, "l1");
      await waitFor(() => got.length === 2);
      await admin.send("CLIENT", ["KILL", "TYPE", "pubsub"]);
      await emit(short!, "s2");
      await emit(short!, "s3");
      // More than the stream keeps: Redis trims it by whole nodes of 100 entries.
      for (let n = 0; n < 400; n++) await emit(long!, "lost");
      await waitFor(
        () => got.includes("s3") && got.includes("gap long"),
        10_000,
      );
      await emit(short!, "s4");
      await emit(long!, "l2");
      await waitFor(() => got.includes("s4") && got.includes("l2"));
      const of = (letter: string) =>
        got.filter((text) => text.includes(letter));
      expect(of("s")).toEqual(["s1", "s2", "s3", "s4"]);
      expect(of("l")).toEqual(["l1", "gap long", "l2"]);
      // The clients never lost their own connection.
      expect(statuses).toEqual([]);
    } finally {
      admin.close();
      socket.close();
    }
  });

  describe("while a process catches up after Redis dropped it", () => {
    /** Two processes, a client of the first, and the connections of that type gone: a reconnect takes at least 250 ms. */
    const scenario = async (dropped: "PUBSUB" | "NORMAL") => {
      const lobby = `lobby:${crypto.randomUUID()}`;
      const app = () => {
        const service = Brick.Service("chat");
        const live = declareSocket(service, {
          name: "live",
          input: {},
          output: { message: Schema.String },
          allowMissingOrigin: true,
          replay: { keep: 100, maxAgeMs: 60_000 },
          rooms: () => Effect.succeed([lobby]),
          join: () => Effect.succeed(true),
          handlers: {},
        });
        const broker = connected();
        const baseUrl = start({ services: [service], sockets: { broker } });
        return { live, broker, url: `${baseUrl}/v2/chat/live` };
      };
      const [near, far] = [app(), app()];
      const client = async () => {
        const { ws, received } = await connect(near.url, "");
        return {
          of: (room: string) =>
            (received as { event: string; data: any; room?: string }[])
              .filter((frame) => frame.event === "message")
              .filter((frame) => frame.room === room)
              .map((frame) => frame.data),
          join: (room: string) => {
            ws.send(JSON.stringify({ event: "$join", data: { room } }));
            return waitFor(
              () =>
                received.some(
                  (frame: any) =>
                    frame.event === "$join" && frame.data.room === room,
                ),
              5000,
            );
          },
        };
      };
      const emit = (room: string, text: string) =>
        run(far.live.emit(room, "message", text));
      const old = await client();
      const room = `doc:${crypto.randomUUID()}`;
      await old.join(room);
      for (let i = 0; i < 40 && !old.of(lobby).length; i++) {
        await emit(lobby, "live");
        await Bun.sleep(25);
      }
      const admin = new Bun.RedisClient(url!);
      const drop = (type: string) =>
        admin.send("CLIENT", ["KILL", "TYPE", type]);
      await drop("PUBSUB");
      if (dropped === "NORMAL") await drop("NORMAL");
      return { lobby, room, far, client, emit, old, admin };
    };
    const texts = (all: string[]) => all.filter((text) => text !== "live");

    it("gives a new connection only what was emitted after it joined", async () => {
      const { lobby, room, far, client, emit, old, admin } =
        await scenario("PUBSUB");
      try {
        for (const topic of [lobby, room]) {
          await emit(topic, "missed 1");
          await emit(topic, "missed 2");
        }
        // On the connection the emits went out on, so they are in Redis now.
        await far.broker.head!(lobby);
        // Redis tells a room's position to the millisecond.
        await Bun.sleep(5);
        const late = await client();
        const joined = late.join(room);
        await Bun.sleep(20);
        await emit(lobby, "after 1");
        await joined;
        await emit(room, "after 1");
        for (const topic of [lobby, room]) {
          await emit(topic, "after 2");
          await waitFor(
            () => [old, late].every(({ of }) => of(topic).includes("after 2")),
            5000,
          );
          expect(texts(old.of(topic))).toEqual([
            "missed 1",
            "missed 2",
            "after 1",
            "after 2",
          ]);
          expect(late.of(topic)).toEqual(["after 1", "after 2"]);
        }
      } finally {
        admin.close();
      }
    });

    it("gives a new connection what was emitted while it waited for Redis", async () => {
      const { lobby, client, old, admin } = await scenario("NORMAL");
      try {
        const late = await client();
        await Bun.sleep(20);
        // As another process, whose own connection is up, keeps an emit.
        await admin.send("XADD", [
          `brick:socket:stream:chat.live:${lobby}`,
          "*",
          "m",
          JSON.stringify({ event: "message", data: "while away" }),
        ]);
        await waitFor(() => texts(old.of(lobby)).length === 1, 5000);
        await waitFor(() => late.of(lobby).length === 1);
        expect(late.of(lobby)).toEqual(["while away"]);
      } finally {
        admin.close();
      }
    });
  });
});

it("backs off Redis reconnects exponentially, capped at 30 s", () => {
  for (const [failures, low, high] of [
    [0, 250, 500],
    [3, 2000, 4000],
    [20, 15_000, 30_000],
  ])
    for (let i = 0; i < 20; i++) {
      const delay = reconnectDelay(failures!);
      expect(delay).toBeGreaterThanOrEqual(low!);
      expect(delay).toBeLessThanOrEqual(high!);
    }
});

it("waits out the backoff instead of dialing Redis on every get()", async () => {
  const bun = Bun;
  const original = bun.RedisClient;
  const unreachable = "redis://127.0.0.1:1";
  let dialsToUnreachable = 0;
  bun.RedisClient = class extends original {
    constructor(...args: any[]) {
      super(...args);
      if (args[0] === unreachable) dialsToUnreachable++;
    }
  };
  // Nothing listens on port 1, so every connection fails.
  const redis = connection(unreachable, () => {});
  try {
    redis.get();
    // Let the first dial fail; the backoff (at least 250 ms) is still running.
    await Bun.sleep(50);
    for (let i = 0; i < 100; i++) redis.get();
    expect(dialsToUnreachable).toBe(1);
  } finally {
    redis.close();
    bun.RedisClient = original;
  }
});

it("forgets a caller that stopped waiting for Redis", async () => {
  const redis = connection("redis://127.0.0.1:1", () => {});
  const objects = () => {
    Bun.gc(true);
    return heapStats().objectCount;
  };
  const before = objects();
  // Nothing listens on port 1: each call waits its 1 ms out, then goes on without Redis.
  await Promise.all(Array.from({ length: 20_000 }, () => redis.opened(1)));
  // Each stale waiter would keep several objects alive.
  expect(objects() - before).toBeLessThan(5_000);
  redis.close();
});

it("logs a failed publish once, and keeps going", async () => {
  const bun = Bun as any;
  const original = bun.RedisClient;
  bun.RedisClient = class {
    connected = false;
    onclose?: () => void;
    async connect() {
      this.connected = true;
    }
    async publish() {
      throw new Error("READONLY");
    }
    close() {}
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const broker = redisBroker({ url: "redis://fake" });
  try {
    await broker.head!("room");
    for (let i = 0; i < 2; i++) {
      broker.publish({ type: "kick", topic: "room" });
      // The publish fails asynchronously; one turn lets its rejection land.
      await Bun.sleep(0);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("PUBLISH failed");
  } finally {
    broker.close!();
    warn.mockRestore();
    bun.RedisClient = original;
  }
});

it.skipIf(!url)(
  "subscribes a channel again when its SUBSCRIBE failed on a live connection",
  async () => {
    const admin = new Bun.RedisClient(url!);
    const user = `u${crypto.randomUUID().slice(0, 8)}`;
    // A user who may do everything but subscribe, until the test says otherwise.
    await admin.send("ACL", [
      "SETUSER",
      user,
      "on",
      ">p",
      "~*",
      "&*",
      "+@all",
      "-subscribe",
    ]);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const login = new URL(url!);
    login.username = user;
    login.password = "p";
    const broker = redisBroker({ url: login.toString() });
    try {
      const got: unknown[] = [];
      const topic = `t${crypto.randomUUID()}`;
      broker.subscribe(topic, (message) => got.push(message));
      await broker.ready!(topic);
      expect(String(warn.mock.calls[0]?.[0])).toContain("SUBSCRIBE failed");
      await admin.send("ACL", ["SETUSER", user, "+subscribe"]);
      await waitFor(() => {
        broker.publish({ type: "kick", topic });
        return got.length > 0;
      }, 5000);
      // A listener left from the failed attempt would deliver twice.
      await Bun.sleep(100);
      const delivered = got.length;
      broker.publish({ type: "kick", topic });
      await waitFor(() => got.length > delivered);
      await Bun.sleep(100);
      expect(got.length - delivered).toBe(1);
    } finally {
      warn.mockRestore();
      broker.close!();
      await admin.send("ACL", ["DELUSER", user]);
      admin.close();
    }
  },
);
