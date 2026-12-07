import { isIPv4, isIPv6 } from "node:net";
import { Effect } from "effect";
import type { Stage } from "./action";
import { CurrentIdentity, type Identity } from "./actor";
import { RateLimited } from "./errors";
import {
  requireStorage,
  storageKey,
  type Counter,
  type FrameworkStorage,
  type KeyValueStorage,
  type StorageError,
} from "./storage";

/**
 * A limit on how often an action runs: at most `max` calls per `windowMs`, per key.
 * A fixed window, counted in the service's or the app's key-value storage.
 */
export interface RateLimit<TInput = any, TCtx = any> {
  /**
   * Whose calls count together: `"actor"` (the `identity` of the service's
   * middleware; an anonymous caller counts by IP), `"ip"` (the client address;
   * skipped when there is none, as in-process), or a function of the validated
   * input and the context. A function that returns `null` or `undefined` skips
   * this limit for the call.
   *
   * `"ip"` and a function count before the service's middleware runs, so a
   * caller the middleware refuses (a guessed token, a wrong id) still counts.
   * `"actor"` counts after it, once the identity is known.
   */
  readonly per:
    | "actor"
    | "ip"
    | ((args: { input: TInput; ctx: TCtx }) => string | null | undefined);
  /** Calls allowed per window. */
  readonly max: number;
  /** The window's length in milliseconds. */
  readonly windowMs: number;
}

/** One limit, or several that all apply. */
export type RateLimits<TInput = any, TCtx = any> =
  | RateLimit<TInput, TCtx>
  | readonly RateLimit<TInput, TCtx>[];

/** Where an app finds the client address, given the request and the socket peer: a non-empty string, or `undefined` for none. It must not be async. */
export type ClientIp = (args: {
  request: Request;
  peer: string | undefined;
}) => string | undefined;

interface AddressSource {
  readonly clientIp?: ClientIp | undefined;
  readonly server?: () =>
    | { requestIP(request: Request): { address: string } | null }
    | null
    | undefined;
}
const sources = new WeakMap<Request, AddressSource>();

const CLIENT_REQUEST = Symbol.for("brickkit.effect.clientRequest");

/**
 * Lets a call to another service (`useService`) count against the client of the
 * request that started it: `to` keeps the request apart from its own `request`.
 */
export function carryClientRequest(to: object, from: object | undefined): void {
  const request =
    (from as Record<symbol, Request | undefined> | undefined)?.[
      CLIENT_REQUEST
    ] ?? (from as { request?: Request } | undefined)?.request;
  if (request && sources.has(request))
    (to as Record<symbol, Request>)[CLIENT_REQUEST] = request;
}

/** Tells rate limits where `request` came from: the socket server that holds its peer, and the app's `clientIp`. */
export function markAddressSource(
  request: Request,
  source: AddressSource,
): void {
  sources.set(request, source);
}

/**
 * The client address of a call as rate limits count it, or `undefined` when it
 * has none: in-process without a request, or `app.handle` without `clientIp`.
 * An IPv4-mapped or NAT64 IPv6 address counts as its IPv4 address, any other
 * IPv6 address by its /64, and every spelling of one address the same. For a
 * custom `per` that combines it with another key.
 *
 * @throws When `clientIp` returns anything but a non-empty string or `undefined`.
 */
export function clientAddress(ctx: { request?: Request }): string | undefined {
  const request =
    (ctx as Record<symbol, Request | undefined>)[CLIENT_REQUEST] ?? ctx.request;
  const source = request && sources.get(request);
  if (!request || !source) return undefined;
  const peer = source.server?.()?.requestIP(request)?.address ?? undefined;
  const ip: unknown = source.clientIp
    ? source.clientIp({ request, peer })
    : peer;
  if (ip !== undefined && (typeof ip !== "string" || ip === ""))
    throw new Error(
      `clientIp must return a non-empty string, or undefined when there is no address; it returned ${ip === "" ? "an empty string" : ip instanceof Promise ? "a promise (it must not be async)" : String(ip)}`,
    );
  return ip === undefined ? undefined : addressKey(ip as string);
}

function addressKey(address: string): string {
  const ip = address.trim().toLowerCase().replace(/%.*$/, "");
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return address;
  const [head = "", tail] = ip.split("::");
  const split = (part: string | undefined) => (part ? part.split(":") : []);
  const left = split(head);
  const right = split(tail);
  const groups = (part: string[]) =>
    part.flatMap((group) => {
      if (!group.includes(".")) return [parseInt(group, 16)];
      const [a, b, c, d] = group.split(".").map(Number) as number[];
      return [(a! << 8) | b!, (c! << 8) | d!];
    });
  const l = groups(left);
  const r = groups(right);
  const all = [...l, ...Array(8 - l.length - r.length).fill(0), ...r];
  // Mapped (::ffff:a.b.c.d) and translated (64:ff9b::a.b.c.d, RFC 6052) IPv4.
  const head6 = all.slice(0, 6).join(":");
  if (head6 === "0:0:0:0:0:65535" || head6 === "100:65435:0:0:0:0")
    return [all[6]! >> 8, all[6]! & 255, all[7]! >> 8, all[7]! & 255].join(".");
  return `${all
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/** The limits of an action's `rateLimit`, checked. */
export function rateLimitsOf(config: {
  name: string;
  rateLimit?: RateLimits | undefined;
}): readonly RateLimit[] | undefined {
  const { rateLimit } = config;
  if (rateLimit === undefined) return undefined;
  const limits: readonly RateLimit[] = Array.isArray(rateLimit)
    ? rateLimit
    : [rateLimit as RateLimit];
  if (!limits.length)
    throw new Error(
      `Action '${config.name}': rateLimit is an empty list, which limits nothing. Give it at least one limit, or remove it.`,
    );
  for (const { per, max, windowMs } of limits)
    if (
      !(per === "actor" || per === "ip" || typeof per === "function") ||
      !Number.isSafeInteger(max) ||
      max < 1 ||
      !Number.isSafeInteger(windowMs) ||
      windowMs < 1
    )
      throw new Error(
        `Action '${config.name}': each rateLimit needs per ("actor", "ip" or a function) and max and windowMs as positive integers`,
      );
  return limits;
}

interface Fallback {
  active: boolean;
  counters: Map<string, { count: number; expiresAt: number }>;
  probeAt: number;
  healthySince?: number | undefined;
  sweepAt: number;
}
const QUIET_MS = 10_000;
const PROBE_MS = 1_000;
const SWEEP_MS = 1_000;
const fallbacks = new WeakMap<FrameworkStorage, Fallback>();

function sweep(fallback: Fallback, now: number): void {
  for (const [key, entry] of fallback.counters)
    if (entry.expiresAt <= now) fallback.counters.delete(key);
  fallback.sweepAt = now + SWEEP_MS;
}

function countInMemory(
  fallback: Fallback,
  key: string,
  windowMs: number,
  now: number,
): Counter {
  if (now >= fallback.sweepAt) sweep(fallback, now);
  let entry = fallback.counters.get(key);
  if (!entry || entry.expiresAt <= now)
    fallback.counters.set(
      key,
      (entry = { count: 0, expiresAt: now + windowMs }),
    );
  entry.count++;
  return {
    count: entry.count,
    expiresInMs: Math.max(1, entry.expiresAt - now),
  };
}

function probe(
  storage: FrameworkStorage,
  fallback: Fallback,
  key: string,
  windowMs: number,
): void {
  const answered = () => {
    const now = Date.now();
    fallback.healthySince ??= now;
    if (
      fallback.active &&
      fallback.healthySince !== undefined &&
      now - fallback.healthySince >= QUIET_MS
    ) {
      fallback.active = false;
      console.warn(
        "[Brick-TS] Rate limits: storage is back; counting there again.",
      );
    }
  };
  Effect.runFork(
    storage.increment(key, windowMs).pipe(
      Effect.map(answered),
      Effect.catchTag("StorageUnavailableError", () =>
        Effect.sync(() => {
          fallback.healthySince = undefined;
        }),
      ),
      Effect.catchCause(() => Effect.sync(answered)),
    ),
  );
}

/** Counts one hit. While the storage is unavailable it counts in this process's memory, probes it once a second, and goes back after it has answered for a while. */
function increment(
  storage: FrameworkStorage,
  key: string,
  windowMs: number,
): Effect.Effect<Counter, StorageError> {
  return Effect.suspend(() => {
    let fallback = fallbacks.get(storage);
    if (fallback) {
      const now = Date.now();
      if (fallback.active) {
        if (now >= fallback.probeAt) {
          fallback.probeAt = now + PROBE_MS;
          probe(storage, fallback, key, windowMs);
        }
        return Effect.succeed(countInMemory(fallback, key, windowMs, now));
      }
      if (now >= fallback.sweepAt) {
        sweep(fallback, now);
        if (!fallback.counters.size) fallbacks.delete(storage);
      }
    }
    return storage.increment(key, windowMs).pipe(
      Effect.catchTag("StorageUnavailableError", (error) =>
        Effect.sync(() => {
          const now = Date.now();
          let current = fallbacks.get(storage);
          if (!current)
            fallbacks.set(
              storage,
              (current = {
                active: false,
                counters: new Map(),
                probeAt: 0,
                sweepAt: now + SWEEP_MS,
              }),
            );
          if (!current.active) {
            Object.assign(current, {
              active: true,
              probeAt: now + PROBE_MS,
              healthySince: undefined,
            });
            console.warn(
              `[Brick-TS] Rate limits: storage is unavailable (${error.message}); counting in this process's memory until it is back.`,
            );
          }
          return countInMemory(current, key, windowMs, now);
        }),
      ),
    );
  });
}

function keyOf(
  limit: RateLimit,
  input: unknown,
  ctx: any,
  identity: Identity | null,
): string[] | undefined {
  if (typeof limit.per === "function") {
    const key: unknown = limit.per({ input, ctx });
    if (typeof (key as { then?: unknown } | null)?.then === "function") {
      Promise.resolve(key).catch(() => {});
      throw new Error(
        "rateLimit per must return a string, null or undefined; it returned a promise (it must not be async)",
      );
    }
    return key == null ? undefined : ["key", String(key)];
  }
  if (limit.per === "actor") {
    if (identity) return ["actor", identity.id];
  }
  const ip = clientAddress(ctx);
  return ip === undefined ? undefined : ["ip", ip];
}

/**
 * The stage of an action with `rateLimit`: it counts the call in each limit's
 * window and refuses the call over `max` with `RATE_LIMITED` (429), whose
 * `details.retryAfterSeconds` the server sends as `Retry-After`. Two stages
 * count: `before`, for `"ip"` and function-keyed limits, sits ahead of the
 * service's middleware, so a caller it refuses still counts; `after`, for
 * `"actor"`, sits behind it, where the identity is known. Both are behind the
 * input check, so a malformed call is not counted, and ahead of `guard`, so one
 * `guard` refuses is.
 *
 * @throws When a limit is not valid, or limits `per: "actor"` in a service whose middleware declares no `identity`.
 */
export function rateLimitStages(
  config: { name: string; rateLimit?: RateLimits | undefined },
  service: {
    name: string;
    hasIdentity: boolean;
    storage: KeyValueStorage | undefined;
  },
): { before: Stage | undefined; after: Stage | undefined } {
  const limits = rateLimitsOf(config);
  if (!limits) return { before: undefined, after: undefined };
  if (limits.some(({ per }) => per === "actor") && !service.hasIdentity)
    throw new Error(
      `Service "${service.name}": action '${config.name}' limits per "actor", but no middleware of the service declares an identity. Add identity: (actor) => ({ id: actor.id }) to the middleware in defineService("${service.name}", { middleware: [...] }).`,
    );
  const stage = (
    name: string,
    mine: (limit: RateLimit) => boolean,
  ): Stage | undefined =>
    limits.some(mine)
      ? {
          name,
          run: (call, next) => countCall(call, next, mine),
        }
      : undefined;
  const countCall = (
    call: Parameters<Stage["run"]>[0],
    next: Parameters<Stage["run"]>[1],
    mine: (limit: RateLimit) => boolean,
  ) =>
    Effect.gen(function* () {
      const storage = yield* requireStorage(
        service,
        `Action '${config.name}' of service "${service.name}", which declares rateLimit,`,
      );
      const identity = yield* CurrentIdentity;
      for (const [index, limit] of limits.entries()) {
        if (!mine(limit)) continue;
        const key = yield* Effect.sync(() =>
          keyOf(limit, call.input, call.ctx, identity),
        );
        if (!key) continue;
        const { count, expiresInMs } = yield* increment(
          storage,
          storageKey("rate-limit", [
            service.name,
            "action",
            config.name,
            index,
            ...key,
          ]),
          limit.windowMs,
        );
        if (count > limit.max) {
          const retryAfterSeconds = Math.max(1, Math.ceil(expiresInMs / 1000));
          return yield* new RateLimited({
            message: `Too many calls to '${config.name}'; retry in ${retryAfterSeconds} s`,
            details: { retryAfterSeconds },
          });
        }
      }
      return yield* next(call);
    });
  return {
    before: stage("rateLimit", ({ per }) => per !== "actor"),
    after: stage("rateLimitActor", ({ per }) => per === "actor"),
  };
}
