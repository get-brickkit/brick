import { afterAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { Config, Effect } from "effect";
import * as Brick from "../src";
import { track } from "./helpers";

const url = process.env.REDIS_URL;
if (!url && process.env.CI)
  throw new Error("redis storage: REDIS_URL is not set (CI must provide it)");
if (!url) console.warn("[skip] redis storage: skipped, REDIS_URL is not set");

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const fails = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.flip(effect));

const brickSide = (storage: Brick.KeyValueStorage) =>
  Brick.frameworkStorage(storage)!;

function suite(name: string, driver: () => Brick.KeyValueDriver, skip = false) {
  describe.skipIf(skip)(`${name} storage`, () => {
    const storage = Brick.Storage({ driver: driver() });
    const key = (label: string) => `${label}:${crypto.randomUUID()}`;
    afterAll(() => run(storage.close()));

    it("puts, gets and deletes", async () => {
      const k = key("plain");
      expect(await run(storage.get(k))).toBeNull();
      await run(storage.put(k, "v1"));
      expect(await run(storage.get(k))).toBe("v1");
      await run(storage.put(k, "v2"));
      expect(await run(storage.get(k))).toBe("v2");
      await run(storage.delete(k));
      expect(await run(storage.get(k))).toBeNull();
    });

    it("expires a value after ttlMs", async () => {
      const k = key("ttl");
      await run(storage.put(k, "v", 30));
      expect(await run(storage.get(k))).toBe("v");
      await Bun.sleep(60);
      expect(await run(storage.get(k))).toBeNull();
    });

    it("putIfAbsent keeps the stored value and says whether this call stored it", async () => {
      const k = key("once");
      expect(await run(storage.putIfAbsent(k, "first", 1000))).toEqual({
        stored: true,
        value: "first",
      });
      expect(await run(storage.putIfAbsent(k, "second", 1000))).toEqual({
        stored: false,
        value: "first",
      });
      expect(await run(storage.get(k))).toBe("first");
      const racers = await Promise.all(
        Array.from({ length: 20 }, () =>
          run(storage.putIfAbsent(`${k}:race`, "pending", 1000)),
        ),
      );
      expect(racers.filter((racer) => racer.stored)).toHaveLength(1);
      expect(racers.every((racer) => racer.value === "pending")).toBe(true);
      const short = key("once-ttl");
      await run(storage.putIfAbsent(short, "a", 30));
      await Bun.sleep(60);
      expect(await run(storage.putIfAbsent(short, "b", 1000))).toEqual({
        stored: true,
        value: "b",
      });
    });

    it("increments atomically and expires ttlMs after the first hit", async () => {
      const k = key("count");
      const counts = await Promise.all(
        Array.from({ length: 50 }, () => run(storage.increment(k, 1000))),
      );
      expect(counts.map((c) => c.count).toSorted((a, b) => a - b)).toEqual(
        Array.from({ length: 50 }, (_, i) => i + 1),
      );
      for (const { expiresInMs } of counts) {
        expect(expiresInMs).toBeGreaterThan(0);
        expect(expiresInMs).toBeLessThanOrEqual(1000);
      }
      const short = key("count-ttl");
      await run(storage.increment(short, 30));
      await Bun.sleep(60);
      expect((await run(storage.increment(short, 30))).count).toBe(1);
    });

    it("gives a counter an expiry even when its key had none", async () => {
      const k = key("no-ttl");
      await run(storage.put(k, "5"));
      const counter = await run(storage.increment(k, 1000));
      expect(counter.count).toBe(6);
      expect(counter.expiresInMs).toBeGreaterThan(0);
      expect(counter.expiresInMs).toBeLessThanOrEqual(1000);
    });

    it("refuses to count a value that is not an integer", async () => {
      for (const value of ["", " 5 ", "1e3", "0x10", "05", "1.5"]) {
        const k = key("not-counter");
        await run(storage.put(k, value, 1000));
        const error = await fails(storage.increment(k, 1000));
        expect(error).toBeInstanceOf(Brick.StorageError);
        expect(error.message).toBe(
          `Storage: "app:${k}" does not hold a counter`,
        );
        expect(await run(storage.get(k))).toBe(value);
      }
      const k = key("counter");
      await run(storage.put(k, "-3", 1000));
      expect((await run(storage.increment(k, 1000))).count).toBe(-2);
    });

    it("refuses to count past the largest integer with an overflow error, not a not-a-counter one", async () => {
      const k = key("overflow");
      await run(storage.put(k, "9223372036854775807", 1000));
      const error = await fails(storage.increment(k, 1000));
      expect(error.message).toContain("overflow");
      expect((error as { _tag: string })._tag).toBe("StorageError");
      expect(error.message).not.toContain("does not hold a counter");
    });

    it("refuses a ttlMs that is not a positive integer", async () => {
      for (const effect of [
        storage.put(key("bad"), "v", 1e21),
        storage.increment(key("bad"), 0),
        storage.put(key("bad"), "v", 1.5),
      ])
        expect((await fails(effect)).message).toContain(
          "ttlMs must be a positive integer",
        );
    });

    it("compareAndDelete deletes a key only while it holds the expected value, and says whether it did", async () => {
      const side = brickSide(storage);
      const k = key("claim");
      expect(await run(side.compareAndDelete(k, "mine"))).toBe(false);
      await run(side.put(k, "mine", 5000));
      expect(await run(side.compareAndDelete(k, "theirs"))).toBe(false);
      expect(await run(side.get(k))).toBe("mine");
      expect(await run(side.compareAndDelete(k, "mine"))).toBe(true);
      expect(await run(side.get(k))).toBeNull();
      expect(await run(side.compareAndDelete(k, "mine"))).toBe(false);
      expect("compareAndDelete" in storage).toBe(false);
    });

    it("compareAndDelete lets exactly one of several racers delete", async () => {
      const side = brickSide(storage);
      const k = key("race");
      await run(side.put(k, "token", 5000));
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          run(side.compareAndDelete(k, "token")),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("keeps Brick's keys and the app's keys apart", async () => {
      const side = brickSide(storage);
      const k = key("shared");
      await run(storage.put(k, "app"));
      await run(side.put(k, "brick"));
      expect(await run(storage.get(k))).toBe("app");
      expect(await run(side.get(k))).toBe("brick");
      expect(await run(storage.get(`../brick:storage:${k}`))).toBeNull();
      await run(storage.delete(k));
      expect(await run(side.get(k))).toBe("brick");
      await run(side.delete(k));
    });
  });
}

suite("memory", Brick.memory);
suite("redis", () => Brick.redis({ url }), !url);
suite(
  "redis, by a Config",
  () => Brick.redis({ url: Config.succeed(url!) }),
  !url,
);

describe("storageKey", () => {
  it("keeps short parts as JSON, and the key of a part apart from a neighbour that holds its separators", () => {
    expect(Brick.storageKey("rate-limit", ["svc", 1, "a\nb"])).toBe(
      'rate-limit:["svc",1,"a\\nb"]',
    );
    expect(Brick.storageKey("f", ["a,b"])).not.toBe(
      Brick.storageKey("f", ["a", "b"]),
    );
  });

  it("hashes a part over 128 characters into a form no literal part has", () => {
    const long = "x".repeat(129);
    const digest = createHash("sha256").update(long).digest("hex");
    expect(Brick.storageKey("f", [long])).toBe(`f:[{"sha256":"${digest}"}]`);
    expect(Brick.storageKey("f", ["x".repeat(128)])).toBe(
      `f:["${"x".repeat(128)}"]`,
    );
  });
});

describe("Brick.Storage", () => {
  it("refuses something that is not a driver", () => {
    expect(() => Brick.Storage({ driver: {} as never })).toThrow(
      "Brick.Storage needs a driver",
    );
  });

  it("closes the storage when the app stops", async () => {
    let closed = 0;
    const driver = Brick.memory();
    const storage = Brick.Storage({
      driver: { ...driver, close: async () => void closed++ },
    });
    const kv = Brick.Service("kv");
    kv.action({ name: "ping", execute: () => Effect.void });
    const app = Brick.App({
      services: [kv],
      layer: storage.layer,
      requestLogging: false,
    });
    await app.handle(
      new Request("http://localhost/api/kv/ping", { method: "POST" }),
    );
    expect(closed).toBe(0);
    await app.stop();
    expect(closed).toBe(1);
  });

  it("keeps a handle usable inside an action", async () => {
    const storage = Brick.Storage({ driver: Brick.memory() });
    const otp = Brick.Service("otp");
    otp.action({
      name: "issue",
      execute: () =>
        Effect.gen(function* () {
          yield* storage.put("otp:ada", "1234", 5000);
          return yield* storage.get("otp:ada");
        }).pipe(Effect.orDie),
    });
    const app = track(Brick.App({ services: [otp], requestLogging: false }));
    const response = await app.handle(
      new Request("http://localhost/api/otp/issue", { method: "POST" }),
    );
    expect(await response.text()).toBe("1234");
  });
});

describe("redis driver", () => {
  it("does not connect when defined, only on first use", async () => {
    const original = Bun.RedisClient;
    let made = 0;
    (Bun as any).RedisClient = class extends original {
      constructor(...args: ConstructorParameters<typeof original>) {
        super(...args);
        made++;
      }
    };
    try {
      const storage = Brick.Storage({
        driver: Brick.redis({ url: "redis://127.0.0.1:1" }),
      });
      expect(made).toBe(0);
      await Effect.runPromise(Effect.ignore(storage.get("k")));
      expect(made).toBeGreaterThan(0);
      await run(storage.close());
    } finally {
      (Bun as any).RedisClient = original;
    }
  });

  it("fails with StorageUnavailableError when Redis is unreachable", async () => {
    const storage = Brick.Storage({
      driver: Brick.redis({ url: "redis://127.0.0.1:1" }),
    });
    try {
      const started = Date.now();
      const error = await fails(storage.increment("k", 1000));
      expect(error).toBeInstanceOf(Brick.StorageUnavailableError);
      expect(error._tag).toBe("StorageUnavailableError");
      expect(Date.now() - started).toBeLessThan(1500);
      expect(await fails(storage.get("k"))).toBeInstanceOf(
        Brick.StorageUnavailableError,
      );
    } finally {
      await run(storage.close());
    }
  });

  it("fails with StorageUnavailableError when closed while a call waits to connect", async () => {
    const storage = Brick.Storage({
      driver: Brick.redis({ url: "redis://127.0.0.1:1" }),
    });
    const pending = fails(storage.get("k"));
    await Bun.sleep(20);
    await run(storage.close());
    expect(await pending).toBeInstanceOf(Brick.StorageUnavailableError);
  });

  it("times out a command Redis doesn't answer, and reconnects for the next", async () => {
    let connections = 0;
    const frozen = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: () => void connections++,
        data(socket, data) {
          if (data.toString().includes("HELLO"))
            socket.write("%1\r\n+server\r\n+redis\r\n");
        },
      },
    });
    const storage = Brick.Storage({
      driver: Brick.redis({ url: `redis://127.0.0.1:${frozen.port}` }),
    });
    try {
      const started = Date.now();
      const error = await fails(storage.get("k"));
      expect(error).toBeInstanceOf(Brick.StorageUnavailableError);
      expect(Date.now() - started).toBeLessThan(1500);
      expect(await fails(storage.put("k", "v"))).toBeInstanceOf(
        Brick.StorageUnavailableError,
      );
      expect(connections).toBe(2);
    } finally {
      await run(storage.close());
      frozen.stop(true);
    }
  });
});

describe.skipIf(!url)("redis driver, prefix", () => {
  it("keeps two prefixes on one database apart, Brick's keys included", async () => {
    const a = Brick.Storage({ driver: Brick.redis({ url, prefix: "a:" }) });
    const b = Brick.Storage({ driver: Brick.redis({ url, prefix: "b:" }) });
    const k = `prefixed:${crypto.randomUUID()}`;
    try {
      await run(a.put(k, "a", 5000));
      await run(brickSide(a).put(k, "brick-a", 5000));
      expect(await run(b.get(k))).toBeNull();
      expect(await run(brickSide(b).get(k))).toBeNull();
      expect(await run(a.get(k))).toBe("a");
      expect(await run(brickSide(a).get(k))).toBe("brick-a");
      const raw = new Bun.RedisClient(url);
      expect(await raw.get(`a:app:${k}`)).toBe("a");
      expect(await raw.get(`a:brick:storage:${k}`)).toBe("brick-a");
      raw.close();
    } finally {
      await run(a.delete(k));
      await run(brickSide(a).delete(k));
      await run(a.close());
      await run(b.close());
    }
  });
});
