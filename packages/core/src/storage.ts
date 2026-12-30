import { createHash } from "node:crypto";
import { Clock, Context, Effect, Layer, Option } from "effect";
import { configsOf, holdConfigs, readSetting, type Setting } from "./config";
import { fileStorage, type FileDriver, type FileStorage } from "./file-storage";
import { StorageError, StorageUnavailableError } from "./storage-errors";
import { oneCopyHelp } from "./version";

export { StorageError, StorageUnavailableError };

/** What `increment` returns: the count after this hit, and when the counter expires. */
export interface Counter {
  count: number;
  expiresInMs: number;
}

/** What `putIfAbsent` returns: whether this call stored its value, and the value now stored. */
export interface PutIfAbsentResult {
  stored: boolean;
  value: string;
}

/** Key-value methods: values are strings, durations are milliseconds. */
interface KeyValueMethods {
  /** The value, or `null` when the key is missing or expired. */
  get(
    key: string,
  ): Effect.Effect<string | null, StorageError | StorageUnavailableError>;
  /** Stores the value; without `ttlMs` it never expires. */
  put(
    key: string,
    value: string,
    ttlMs?: number,
  ): Effect.Effect<void, StorageError | StorageUnavailableError>;
  /** Stores the value unless the key exists; says whether it did, and the value now stored. Atomic. */
  putIfAbsent(
    key: string,
    value: string,
    ttlMs: number,
  ): Effect.Effect<PutIfAbsentResult, StorageError | StorageUnavailableError>;
  /** Adds 1 to a counter that expires `ttlMs` after its first hit. Atomic. Fails on a key that holds something other than an integer. */
  increment(
    key: string,
    ttlMs: number,
  ): Effect.Effect<Counter, StorageError | StorageUnavailableError>;
  delete(
    key: string,
  ): Effect.Effect<void, StorageError | StorageUnavailableError>;
  /** Closes the connection, if any. The next call opens a new one. */
  close(): Effect.Effect<void>;
}

/**
 * A driver for key-value storage, such as `redis()` or `memory()`. It sees full
 * keys. `now` is the caller's Effect `Clock` in milliseconds, a `TestClock` in a
 * test; a driver that keeps its own time, as Redis does, ignores it.
 * Brick always passes it; it is optional so a driver can be called directly.
 * Give every call a time limit, as `redis()` does: Brick does not cancel one
 * that never answers, so they pile up.
 */
export interface KeyValueDriver {
  readonly kind: "key-value";
  get(key: string, now?: number): Promise<string | null>;
  put(key: string, value: string, ttlMs?: number, now?: number): Promise<void>;
  putIfAbsent(
    key: string,
    value: string,
    ttlMs: number,
    now?: number,
  ): Promise<PutIfAbsentResult>;
  increment(key: string, ttlMs: number, now?: number): Promise<Counter>;
  delete(key: string): Promise<void>;
  close(): Promise<void>;
  /** `false` when each process has its own values, as with `memory()`. Without it, all processes share them. */
  readonly shared?: boolean;
  /** Deletes the key only while it holds exactly `expected`; says whether it did. Atomic. */
  compareAndDelete(
    key: string,
    expected: string,
    now?: number,
  ): Promise<boolean>;
}

/** Every kind of storage driver; `kind` decides the handle `Brick.Storage` returns. */
export type StorageDriver = KeyValueDriver | FileDriver;

/** The handle of a key-value storage. App keys live apart from Brick's own. */
export interface KeyValueStorage extends KeyValueMethods {
  readonly kind: "key-value";
  /** Closes the storage when the app stops. Put it in the app's `layer`. */
  readonly layer: Layer.Layer<never>;
}

/** Brick's side of a key-value storage: its keys live apart from the app's, and it can delete on a match. */
export interface FrameworkStorage extends KeyValueMethods {
  readonly kind: "key-value";
  compareAndDelete(
    key: string,
    expected: string,
  ): Effect.Effect<boolean, StorageError | StorageUnavailableError>;
}

/** The handle `Brick.Storage` returns for a driver. */
export type StorageOf<D extends StorageDriver> = D extends KeyValueDriver
  ? KeyValueStorage
  : D extends FileDriver
    ? FileStorage
    : never;

const APP_PREFIX = "app:";
const BRICK_PREFIX = "brick:storage:";

/** The framework side of each storage handle. */
const frameworkSides = new WeakMap<object, FrameworkStorage>();

/** The handles whose driver says that processes do not share it. */
const unshared = new WeakSet<object>();

/** The drivers that `redis()` made, and the handles on them. */
const onRedis = new WeakSet<object>();

/** Whether `storage` keeps its values with `redis()`. */
export const isRedis = (storage: KeyValueStorage): boolean =>
  onRedis.has(storage);

/** Whether each process counts for itself in `storage`. */
export const isUnshared = (storage: KeyValueStorage): boolean =>
  unshared.has(storage);

/** Brick's side of a storage the app defined, for the features that keep their own keys in it (rate limits, webhooks). */
export const frameworkStorage = (
  storage: KeyValueStorage,
): FrameworkStorage | undefined => frameworkSides.get(storage);

/** The key-value storage of the app, which `Brick.App({ storage })` provides to every service that has none of its own. */
export class AppStorage extends Context.Service<AppStorage, KeyValueStorage>()(
  "@brickkit/core/AppStorage",
) {}

/**
 * Brick's side of the storage a feature keeps its own keys in: the service's,
 * else the app's. Without one the call dies, saying what needs it.
 */
export const requireStorage = (
  service: { readonly storage: KeyValueStorage | undefined },
  needer: string,
) =>
  Effect.gen(function* () {
    const handle =
      service.storage ??
      Option.getOrUndefined(yield* Effect.serviceOption(AppStorage));
    const side = handle && frameworkStorage(handle);
    if (handle && !side)
      return yield* Effect.die(
        new Error(
          `${needer} cannot use the key-value storage it was given: this copy of @brickkit/core did not make it. Make it with Brick.Storage(). If you did, two copies are installed. ${oneCopyHelp}`,
        ),
      );
    if (!side)
      return yield* Effect.die(
        new Error(
          `${needer} needs a key-value storage, but neither its service nor the app has one. Add one: Brick.App({ storage: Brick.Storage({ driver: memory() }) }) for tests and development, a shared one such as redis() for production, or Brick.Service(name, { storage }).`,
        ),
      );
    return side;
  });

const notACounter = (key: string) =>
  new StorageError({ message: `Storage: "${key}" does not hold a counter` });

const counterOverflow = (key: string) =>
  new StorageError({
    message: `Storage: incrementing "${key}" would overflow`,
  });

const checkTtl = (ttlMs: number | undefined, required: boolean) =>
  (ttlMs === undefined && !required) ||
  (Number.isSafeInteger(ttlMs) && ttlMs! > 0)
    ? Effect.void
    : Effect.fail(
        new StorageError({
          message: `Storage ttlMs must be a positive integer, got ${ttlMs}`,
        }),
      );

/** The key a feature stores under: its name, then its parts as JSON, with a part over 128 characters replaced by its digest. */
export function storageKey(feature: string, parts: unknown[]): string {
  return `${feature}:${JSON.stringify(
    parts.map((part) =>
      typeof part === "string" && part.length > 128
        ? { sha256: createHash("sha256").update(part).digest("hex") }
        : part,
    ),
  )}`;
}

const driven = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (error): StorageError | StorageUnavailableError =>
      error instanceof StorageError || error instanceof StorageUnavailableError
        ? error
        : new StorageUnavailableError({
            message: error instanceof Error ? error.message : String(error),
            cause: error,
          }),
  });

/** The driver to call for each driver whose settings are a `Config`: made once they are read, one per value. */
const resolved = new WeakMap<object, Effect.Effect<KeyValueDriver>>();

/** `make` for a url that is a `Config`. Called by itself, outside an app, it reads the environment. */
function configured(
  url: Setting,
  make: (url: string) => KeyValueDriver,
): KeyValueDriver {
  const made = new Map<string, KeyValueDriver>();
  const settle = Effect.map(Effect.orDie(readSetting(url)), (text) => {
    const driver = made.get(text) ?? make(text);
    made.set(text, driver);
    return driver;
  });
  const now = () => Effect.runPromise(settle);
  const driver: KeyValueDriver = {
    kind: "key-value",
    get: async (...args) => (await now()).get(...args),
    put: async (...args) => (await now()).put(...args),
    putIfAbsent: async (...args) => (await now()).putIfAbsent(...args),
    increment: async (...args) => (await now()).increment(...args),
    delete: async (...args) => (await now()).delete(...args),
    compareAndDelete: async (...args) =>
      (await now()).compareAndDelete(...args),
    close: async () => {
      for (const open of made.values()) await open.close();
    },
  };
  resolved.set(driver, settle);
  return holdConfigs(driver, [url]);
}

/** A driver call given the fiber's clock, so a `TestClock` moves `memory()`'s expiry. */
const timed = <T>(
  given: KeyValueDriver,
  run: (driver: KeyValueDriver, now: number) => Promise<T>,
) =>
  Effect.flatMap(resolved.get(given) ?? Effect.succeed(given), (driver) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      driven(() => run(driver, now)),
    ),
  );

function side(given: KeyValueDriver, prefix: string) {
  return {
    kind: "key-value",
    get: (key: string) =>
      timed(given, (driver, now) => driver.get(prefix + key, now)),
    put: (key: string, value: string, ttlMs?: number) =>
      Effect.andThen(checkTtl(ttlMs, false), () =>
        timed(given, (driver, now) =>
          driver.put(prefix + key, value, ttlMs, now),
        ),
      ),
    putIfAbsent: (key: string, value: string, ttlMs: number) =>
      Effect.andThen(checkTtl(ttlMs, true), () =>
        timed(given, (driver, now) =>
          driver.putIfAbsent(prefix + key, value, ttlMs, now),
        ),
      ),
    increment: (key: string, ttlMs: number) =>
      Effect.andThen(checkTtl(ttlMs, true), () =>
        timed(given, (driver, now) =>
          driver.increment(prefix + key, ttlMs, now),
        ),
      ),
    delete: (key: string) =>
      timed(given, (driver) => driver.delete(prefix + key)),
    close: () => Effect.promise(() => given.close()),
  } as const;
}

/**
 * Declare a storage. The driver decides its kind: `redis()` and `memory()` make
 * key-value storage, `s3()` file storage kept per tenant. Nothing connects until
 * the first call.
 *
 * @param options - `driver`: `redis({ url })`, or `memory()` for tests and local
 * development; `s3({ bucket, prefix, local })` for files.
 * @returns The handle. Key-value: `get`, `put`, `putIfAbsent`, `increment`,
 * `delete` and `close`, each an Effect, and `layer`, which closes it with the
 * app. File: `in(tenant)`, which has `put`, `url`, `get` and `delete`.
 * @example
 * export const cache = Brick.Storage({ driver: redis({ url: Config.Redacted("REDIS_URL") }) });
 * // in an action
 * yield* cache.put(`otp:${input.email}`, code, 5 * 60_000);
 */
export function Storage<D extends StorageDriver>(options: {
  driver: D;
}): StorageOf<D> {
  const driver = options?.driver;
  if (driver?.kind === "file") return fileStorage(driver) as StorageOf<D>;
  if (driver?.kind !== "key-value")
    throw new Error(
      "Brick.Storage needs a driver, such as redis(), memory() or s3()",
    );
  const handle = {
    ...side(driver, APP_PREFIX),
    layer: Layer.effectDiscard(
      Effect.addFinalizer(() => Effect.promise(() => driver.close())),
    ),
  };
  if (driver.shared === false) unshared.add(handle);
  if (onRedis.has(driver)) onRedis.add(handle);
  frameworkSides.set(handle, {
    ...side(driver, BRICK_PREFIX),
    compareAndDelete: (key: string, expected: string) =>
      timed(driver, (driver, now) =>
        driver.compareAndDelete(BRICK_PREFIX + key, expected, now),
      ),
  });
  return holdConfigs(handle, configsOf(driver)) as StorageOf<D>;
}

/** Options of the `redis()` storage driver. */
export interface RedisStorageOptions {
  /** The address, or a `Config` of it, checked when the app starts. Defaults to `REDIS_URL`, then `redis://localhost:6379`. */
  url?: Setting;
  /** Put in front of every key, Brick's own included, so two apps or environments can share one Redis database. */
  prefix?: string;
}

/** How long a command waits for Redis before the storage is called unavailable. */
const REDIS_WAIT_MS = 1000;
const NOT_A_COUNTER = "BRICK_NOT_A_COUNTER";
const INCREMENT = `local n = redis.pcall('INCR', KEYS[1])
if type(n) == 'table' and n.err then
  if string.find(n.err, '^WRONGTYPE') or string.find(n.err, 'not an integer') then return redis.error_reply('${NOT_A_COUNTER}') end
  return n
end
local t = redis.call('PTTL', KEYS[1])
if t < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) t = tonumber(ARGV[1]) end
return {n, t}`;
const PUT_IF_ABSENT = `if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return {1, ARGV[1]} end
return {0, redis.call('GET', KEYS[1])}`;
const COMPARE_AND_DELETE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;
const TIMED_OUT = Symbol("timed out");
const UNAVAILABLE_REPLY =
  /^(LOADING|READONLY|OOM|BUSY|MASTERDOWN|CLUSTERDOWN|NOREPLICAS|MISCONF|TRYAGAIN)\b/;

// From the global, as @types/bun doesn't export RedisClient from "bun" for the .d.ts build.
export type RedisClient = InstanceType<typeof Bun.RedisClient>;

/**
 * Key-value storage in Redis, through Bun's built-in client. Connects on first
 * use and reconnects by itself. While Redis is unreachable, calls fail with
 * `StorageUnavailableError`. A command Redis doesn't answer within a second
 * fails the same way, and the connection is dropped so the next call opens a
 * fresh one.
 *
 * @param options - `url`: defaults to `REDIS_URL`, then `redis://localhost:6379`.
 * `prefix`: put in front of every key, to share one Redis database between apps.
 */
export function redis(options: RedisStorageOptions = {}): KeyValueDriver {
  const { url } = options;
  if (url !== undefined && typeof url !== "string") {
    const held = configured(url, (text) => redis({ ...options, url: text }));
    onRedis.add(held);
    return held;
  }
  const prefix = options.prefix ?? "";
  let client: RedisClient | undefined;
  const unavailable = (message: string, cause?: unknown) =>
    new StorageUnavailableError({ message, cause });
  const send = async (command: string, args: string[]): Promise<any> => {
    const current = (client ??= new Bun.RedisClient(url));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        current.send(command, args),
        new Promise((_, reject) => {
          timer = setTimeout(reject, REDIS_WAIT_MS, TIMED_OUT);
        }),
      ]);
    } catch (error) {
      if (error === TIMED_OUT) {
        if (client === current) client = undefined;
        current.close();
        throw unavailable(
          `Storage: Redis did not answer within ${REDIS_WAIT_MS} ms`,
        );
      }
      if (current.connected) {
        if (UNAVAILABLE_REPLY.test(String((error as Error)?.message)))
          throw unavailable(
            `Storage: Redis cannot serve the command right now (${(error as Error).message})`,
            error,
          );
        // Any other reply is Redis refusing this command, not an outage.
        throw new StorageError({
          message: `Storage: Redis refused the command (${(error as Error)?.message})`,
        });
      }
      if (client === current) client = undefined;
      current.close();
      throw unavailable("Storage: Redis is unreachable", error);
    } finally {
      clearTimeout(timer);
    }
  };
  const driver: KeyValueDriver = {
    kind: "key-value",
    get: (key) => send("GET", [prefix + key]),
    put: async (key, value, ttlMs) => {
      const args = [prefix + key, value];
      await send(
        "SET",
        ttlMs === undefined ? args : [...args, "PX", String(ttlMs)],
      );
    },
    putIfAbsent: async (key, value, ttlMs) => {
      const [stored, now] = await send("EVAL", [
        PUT_IF_ABSENT,
        "1",
        prefix + key,
        value,
        String(ttlMs),
      ]);
      return { stored: stored === 1, value: now };
    },
    increment: async (key, ttlMs) => {
      const [count, expiresInMs] = await send("EVAL", [
        INCREMENT,
        "1",
        prefix + key,
        String(ttlMs),
      ]).catch((error) => {
        throw String(error?.message).includes(NOT_A_COUNTER)
          ? notACounter(key)
          : error;
      });
      return {
        count: Number(count),
        expiresInMs: Math.max(1, Number(expiresInMs)),
      };
    },
    delete: async (key) => {
      await send("DEL", [prefix + key]);
    },
    compareAndDelete: async (key, expected) =>
      (await send("EVAL", [
        COMPARE_AND_DELETE,
        "1",
        prefix + key,
        expected,
      ])) === 1,
    close: async () => {
      client?.close();
      client = undefined;
    },
  };
  onRedis.add(driver);
  return driver;
}

/**
 * Key-value storage in this process's memory, for tests and local development.
 * Lost on restart and not shared between processes. Expiry follows the Effect
 * `Clock` of the call, so `TestClock.adjust` expires keys and ends windows.
 */
export function memory(): KeyValueDriver {
  const entries = new Map<string, { value: string; expiresAt?: number }>();
  const readEvictingExpired = (key: string, now: number) => {
    const entry = entries.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= now) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };
  const expiry = (ttlMs: number | undefined, now: number) =>
    ttlMs === undefined ? undefined : now + ttlMs;
  return {
    kind: "key-value",
    shared: false,
    get: async (key, now = Date.now()) =>
      readEvictingExpired(key, now)?.value ?? null,
    put: async (key, value, ttlMs, now = Date.now()) => {
      entries.set(key, { value, expiresAt: expiry(ttlMs, now) });
    },
    putIfAbsent: async (key, value, ttlMs, now = Date.now()) => {
      const entry = readEvictingExpired(key, now);
      if (entry) return { stored: false, value: entry.value };
      entries.set(key, { value, expiresAt: expiry(ttlMs, now) });
      return { stored: true, value };
    },
    increment: async (key, ttlMs, now = Date.now()) => {
      const entry = readEvictingExpired(key, now) ?? { value: "0" };
      // What Redis's INCR takes: a plain integer, no spaces, signs, exponents or leading zeros.
      const count = Number(entry.value) + 1;
      if (!/^(0|-?[1-9][0-9]*)$/.test(entry.value)) throw notACounter(key);
      if (!Number.isSafeInteger(count)) throw counterOverflow(key);
      const expiresAt = entry.expiresAt ?? now + ttlMs;
      entries.set(key, { value: String(count), expiresAt });
      return { count, expiresInMs: Math.max(1, expiresAt - now) };
    },
    delete: async (key) => {
      entries.delete(key);
    },
    compareAndDelete: async (key, expected, now = Date.now()) =>
      readEvictingExpired(key, now)?.value === expected && entries.delete(key),
    close: async () => {},
  };
}
