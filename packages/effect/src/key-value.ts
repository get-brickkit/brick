import { createHash } from "node:crypto";
import { Context, Data, Effect, Layer, Option } from "effect";

/** What `increment` returns: the count after this hit, and when the counter expires. */
export interface Counter {
  readonly count: number;
  readonly expiresInMs: number;
}

/** What `putIfAbsent` returns: whether this call stored its value, and the value now stored. */
export interface PutIfAbsentResult {
  readonly stored: boolean;
  readonly value: string;
}

/** A storage could not be reached, or did not answer in time. A write that fails with it may still have been applied. */
export class StorageUnavailableError extends Data.TaggedError(
  "StorageUnavailableError",
)<{ readonly message: string; readonly cause?: unknown }> {}

type Op<A> = Effect.Effect<A, StorageUnavailableError>;

/** The operations rate limits and webhook replay need from a key-value store: values are strings, durations are milliseconds. */
export interface KeyValueStore {
  /** The value, or `null` when the key is missing or expired. */
  get(key: string): Op<string | null>;
  /** Stores the value; without `ttlMs` it never expires. */
  put(key: string, value: string, ttlMs?: number): Op<void>;
  /** Stores the value unless the key exists; says whether it did, and the value now stored. Atomic. */
  putIfAbsent(key: string, value: string, ttlMs: number): Op<PutIfAbsentResult>;
  /** Adds 1 to a counter that expires `ttlMs` after its first hit. Atomic. */
  increment(key: string, ttlMs: number): Op<Counter>;
  delete(key: string): Op<void>;
  /** Deletes the key only while it holds exactly `expected`; says whether it did. Atomic. */
  compareAndDelete(key: string, expected: string): Op<boolean>;
}

/** The key-value store of the app, which `layer` provides: counts rate limits and remembers handled webhook events. */
export class KeyValueStorage extends Context.Service<
  KeyValueStorage,
  KeyValueStore
>()("@brickkit/effect/KeyValueStorage") {}

/** The app's `KeyValueStorage`; without one in the layer the call dies, saying what needs it. */
export const requireStorage = (needer: string) =>
  Effect.flatMap(
    Effect.serviceOption(KeyValueStorage),
    Option.match({
      onNone: () =>
        Effect.die(
          new Error(
            `${needer} needs a key-value storage, but the app's layer provides none. Add one: brick({ layer: memoryStorage() }) for tests and development, or a shared storage for production.`,
          ),
        ),
      onSome: Effect.succeed,
    }),
  );

/** Key-value storage in this process's memory, for tests and local development. Lost on restart and not shared between processes. */
export function memoryStorage(): Layer.Layer<KeyValueStorage> {
  const entries = new Map<string, { value: string; expiresAt?: number }>();
  const live = (key: string) => {
    const entry = entries.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };
  const expiry = (ttlMs?: number) =>
    ttlMs === undefined ? undefined : Date.now() + ttlMs;
  return Layer.succeed(KeyValueStorage)(
    KeyValueStorage.of({
      get: (key) => Effect.sync(() => live(key)?.value ?? null),
      put: (key, value, ttlMs) =>
        Effect.sync(() => {
          entries.set(key, { value, expiresAt: expiry(ttlMs) });
        }),
      putIfAbsent: (key, value, ttlMs) =>
        Effect.sync(() => {
          const entry = live(key);
          if (entry) return { stored: false, value: entry.value };
          entries.set(key, { value, expiresAt: expiry(ttlMs) });
          return { stored: true, value };
        }),
      increment: (key, ttlMs) =>
        Effect.sync(() => {
          const entry = live(key);
          // What Redis's INCR takes: a plain integer, no spaces, signs, exponents or leading zeros.
          if (entry && !/^(0|-?[1-9][0-9]*)$/.test(entry.value))
            throw new Error(`Storage: "${key}" does not hold a counter`);
          const count = Number(entry?.value ?? 0) + 1;
          if (!Number.isSafeInteger(count))
            throw new Error(`Storage: incrementing "${key}" would overflow`);
          const expiresAt = entry?.expiresAt ?? Date.now() + ttlMs;
          entries.set(key, { value: String(count), expiresAt });
          return { count, expiresInMs: Math.max(1, expiresAt - Date.now()) };
        }),
      delete: (key) =>
        Effect.sync(() => {
          entries.delete(key);
        }),
      compareAndDelete: (key, expected) =>
        Effect.sync(() => live(key)?.value === expected && entries.delete(key)),
    }),
  );
}

/** The key under which a feature stores something: a part longer than 128 characters is hashed, so keys stay short. */
export function storageKey(feature: string, parts: readonly unknown[]): string {
  return `${feature}:${JSON.stringify(
    parts.map((part) =>
      typeof part === "string" && part.length > 128
        ? { sha256: createHash("sha256").update(part).digest("hex") }
        : part,
    ),
  )}`;
}
