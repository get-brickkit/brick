import { describe, expect, it, setSystemTime } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { memory, type KeyValueDriver } from "@brickkit/core";
import { Context, Effect } from "effect";
import { keyObject, storageDriver } from "../src/cloudflare/storage";

interface Disk {
  data: Map<string, any>;
  alarm?: number;
}
/** The objects of one namespace, over maps. `evict` drops them from memory, as Cloudflare does. */
function namespace() {
  const disks = new Map<string, Disk>();
  let live = new Map<string, any>();
  const stub = (name: string) => {
    const disk: Disk = disks.get(name) ?? { data: new Map() };
    disks.set(name, disk);
    const storage = {
      get: (key: string) => Effect.sync(() => disk.data.get(key)),
      put: (key: string, value: unknown) =>
        Effect.promise(async () => {
          await Bun.sleep(1);
          disk.data.set(key, structuredClone(value));
        }),
      deleteAll: () => Effect.sync(() => disk.data.clear()),
      setAlarm: (at: number) => Effect.sync(() => void (disk.alarm = at)),
      deleteAlarm: () => Effect.sync(() => void delete disk.alarm),
    };
    if (!live.has(name))
      live.set(
        name,
        Effect.runSync(
          Effect.flatten(keyObject).pipe(
            Effect.provideService(Cloudflare.DurableObjectState, {
              storage,
            } as never),
          ) as Effect.Effect<any>,
        ),
      );
    return live.get(name);
  };
  return {
    keys: { getByName: stub } as never,
    disks,
    evict: () => (live = new Map()),
    ring: (name: string) => Effect.runPromise(stub(name).alarm()),
  };
}
const drivers = (): [string, () => KeyValueDriver][] => [
  ["memory", memory],
  ["Durable Objects", () => storageDriver(namespace().keys, Context.empty())],
];

describe.each(drivers())("storage in %s", (_, make) => {
  it("stores, expires and deletes", async () => {
    const driver = make();
    setSystemTime(new Date(1_000_000));
    expect(await driver.get("a")).toBeNull();
    await driver.put("a", "1");
    await driver.put("b", "2", 1000);
    expect([await driver.get("a"), await driver.get("b")]).toEqual(["1", "2"]);
    setSystemTime(new Date(1_001_000));
    expect([await driver.get("a"), await driver.get("b")]).toEqual(["1", null]);
    await driver.delete("a");
    expect(await driver.get("a")).toBeNull();
    setSystemTime();
  });

  it("stores once when many try at once", async () => {
    const driver = make();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, n) =>
        driver.putIfAbsent("a", String(n), 1000),
      ),
    );
    expect(results.filter(({ stored }) => stored)).toHaveLength(1);
    expect(new Set(results.map(({ value }) => value)).size).toBe(1);
  });

  it("counts every hit in one window", async () => {
    const driver = make();
    setSystemTime(new Date(1_000_000));
    const counts = await Promise.all(
      Array.from({ length: 20 }, () => driver.increment("a", 1000)),
    );
    expect(counts.map(({ count }) => count).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, n) => n + 1),
    );
    setSystemTime(new Date(1_000_400));
    expect(await driver.increment("a", 1000)).toEqual({
      count: 21,
      expiresInMs: 600,
    });
    setSystemTime(new Date(1_001_000));
    expect(await driver.increment("a", 1000)).toEqual({
      count: 1,
      expiresInMs: 1000,
    });
    setSystemTime();
  });

  it("refuses to count what is no counter", async () => {
    const driver = make();
    await driver.put("a", "text");
    await expect(driver.increment("a", 1000)).rejects.toThrow("counter");
    await driver.put("b", "41");
    expect((await driver.increment("b", 1000)).count).toBe(42);
    await driver.put("c", String(Number.MAX_SAFE_INTEGER));
    await expect(driver.increment("c", 1000)).rejects.toThrow("overflow");
  });

  it("deletes only the value it is told", async () => {
    const driver = make();
    await driver.put("a", "mine");
    expect(await driver.compareAndDelete("a", "theirs")).toBe(false);
    expect(await driver.compareAndDelete("a", "mine")).toBe(true);
    expect(await driver.compareAndDelete("a", "mine")).toBe(false);
  });
});

describe("the object of a key", () => {
  it("keeps its value when it leaves memory", async () => {
    const { keys, evict } = namespace();
    const driver = storageDriver(keys, Context.empty());
    await driver.increment("a", 60_000);
    evict();
    expect((await driver.increment("a", 60_000)).count).toBe(2);
  });

  it("clears itself at its alarm, and not before it expired", async () => {
    const { keys, disks, ring } = namespace();
    const driver = storageDriver(keys, Context.empty());
    setSystemTime(new Date(1_000_000));
    await driver.put("a", "1", 1000);
    expect(disks.get("a")!.alarm).toBe(1_001_000);
    await ring("a");
    expect(await driver.get("a")).toBe("1");
    setSystemTime(new Date(1_001_000));
    await ring("a");
    expect(disks.get("a")).toEqual({ data: new Map() });
    setSystemTime();
  });

  it("is one per key", async () => {
    const { keys, disks } = namespace();
    const driver = storageDriver(keys, Context.empty());
    await driver.put("a", "1");
    await driver.put("b", "1");
    expect([...disks.keys()]).toEqual(["a", "b"]);
  });
});
