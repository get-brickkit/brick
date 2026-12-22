import * as Cloudflare from "@alchemy.run/cloudflare";
import { StorageError, type KeyValueDriver } from "@brickkit/core";
import { type Context, Effect } from "effect";
import { declareObject, type Objects } from "./object";

interface Entry {
  readonly value: string;
  readonly expiresAt?: number;
}

const ENTRY = "entry";
const COUNTER = /^(0|-?[1-9][0-9]*)$/;

/**
 * One key of the storage. The object holds the entry in memory and writes every
 * change through, so each method decides without waiting and is atomic. Its
 * alarm deletes the entry when it expires: an object that stores nothing costs nothing.
 */
export const keyObject = Effect.gen(function* () {
  const { storage } = yield* Cloudflare.DurableObjectState;
  return Effect.gen(function* () {
    let entry = yield* storage.get<Entry>(ENTRY);
    const live = () => {
      if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now())
        entry = undefined;
      return entry;
    };
    const clear = Effect.suspend(() => {
      entry = undefined;
      return Effect.andThen(storage.deleteAlarm(), storage.deleteAll());
    });
    const store = (value: string, ttlMs: number | undefined) =>
      Effect.suspend(() => {
        const expiresAt = ttlMs === undefined ? undefined : Date.now() + ttlMs;
        entry = { value, ...(expiresAt !== undefined && { expiresAt }) };
        return Effect.andThen(
          storage.put(ENTRY, entry),
          expiresAt === undefined
            ? storage.deleteAlarm()
            : storage.setAlarm(expiresAt),
        );
      });
    return {
      get: () => Effect.sync(() => live()?.value ?? null),
      put: (value: string, ttlMs?: number) => store(value, ttlMs),
      putIfAbsent: (value: string, ttlMs: number) =>
        Effect.suspend(() => {
          const found = live();
          return found
            ? Effect.succeed({ stored: false, value: found.value })
            : Effect.as(store(value, ttlMs), { stored: true, value });
        }),
      /** `undefined` when the key holds no counter, or one that is full. */
      increment: (ttlMs: number) =>
        Effect.suspend(() => {
          const found = live();
          const count = Number(found?.value ?? "0") + 1;
          if (found && !COUNTER.test(found.value)) return Effect.undefined;
          if (!Number.isSafeInteger(count)) return Effect.undefined;
          if (!found)
            return Effect.as(store("1", ttlMs), { count, expiresInMs: ttlMs });
          entry = { ...found, value: String(count) };
          // A key stored without an expiry gets one from its first hit.
          return found.expiresAt === undefined
            ? Effect.as(store(entry.value, ttlMs), {
                count,
                expiresInMs: ttlMs,
              })
            : Effect.as(storage.put(ENTRY, entry), {
                count,
                expiresInMs: Math.max(1, found.expiresAt - Date.now()),
              });
        }),
      delete: () => clear,
      compareAndDelete: (expected: string) =>
        Effect.suspend(() =>
          live()?.value === expected
            ? Effect.as(clear, true)
            : Effect.succeed(false),
        ),
      alarm: () =>
        Effect.suspend(() => {
          const found = live();
          if (!found) return clear;
          return found.expiresAt === undefined
            ? Effect.void
            : storage.setAlarm(found.expiresAt);
        }),
    };
  });
});

/** The app's storage, one Durable Object per key, so no one object is a bottleneck. */
export const StorageObject = (id: string) =>
  declareObject(`${id}Storage`, keyObject);

type Keys = Objects<Effect.Success<Effect.Success<typeof keyObject>>>;

/** The driver over the objects. `context` is the Worker's: a stub is made for each call, in the event that calls. */
export function storageDriver(
  keys: Keys,
  context: Context.Context<never>,
): KeyValueDriver {
  const at = (key: string) => keys.getByName(key);
  const run = <A>(effect: Effect.Effect<A, unknown, any>) =>
    Effect.runPromise(
      Effect.provideContext(effect as Effect.Effect<A, unknown>, context),
    );
  return {
    kind: "key-value",
    get: (key) => run(at(key).get()),
    put: (key, value, ttlMs) => run(at(key).put(value, ttlMs)),
    putIfAbsent: (key, value, ttlMs) => run(at(key).putIfAbsent(value, ttlMs)),
    increment: async (key, ttlMs) => {
      const counter = await run(at(key).increment(ttlMs));
      if (!counter)
        throw new StorageError({
          message: `Storage: "${key}" does not hold a counter, or one more would overflow it`,
        });
      return counter;
    },
    delete: (key) => run(at(key).delete()),
    compareAndDelete: (key, expected) =>
      run(at(key).compareAndDelete(expected)),
    close: async () => {},
  };
}
