import { isIPv4, isIPv6 } from "node:net";
import { Clock, Effect } from "effect";
import type { Stage } from "./action";
import { CurrentIdentity, type Identity } from "./actor";
import type { EndpointLimitContext, EndpointLimitInput } from "./endpoints";
import { BrickError, RateLimited, quietFailure } from "./errors";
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
   * skipped when there is none, as in-process, with one warning when the call
   * came as a request: set the app's `clientIp`), or a function of the validated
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
  /**
   * What a call does while the storage cannot be reached. `"count"` (the
   * default) keeps serving: it counts in this process's memory, so the limit
   * holds per instance instead of across them. `"reject"` refuses the call with
   * `SERVICE_UNAVAILABLE` (503) with `Retry-After: 1` until the storage
   * answers again: strict, at the cost of availability. Choose per limit:
   * `"reject"` for a login, `"count"` for a tracking pixel.
   *
   * Once a second the next call probes the storage. A `"count"` limit goes back
   * to it after it has answered for ten seconds. A `"reject"` limit goes back as
   * soon as a call finds it answering. A 503 is neither logged per call nor
   * given to `onError`; one warning marks the start of the outage.
   */
  readonly whenStorageDown?: "count" | "reject";
}

/** One limit, or several that all apply. */
export type RateLimits<TInput = any, TCtx = any> =
  | RateLimit<TInput, TCtx>
  | readonly RateLimit<TInput, TCtx>[];

/** The OpenAPI `Retry-After` header of the 503 a rate limit answers, and of an endpoint's 429. */
export const retryAfterHeader = {
  description: "Seconds to wait before retrying",
  schema: { type: "integer", minimum: 1 },
};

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
/** On the request itself: a WeakMap entry for each request took a tenth of the CPU of a small action. */
const SOURCE = Symbol("brick.addressSource");
type Sourced = Request & { [SOURCE]?: AddressSource };
/** The sources of requests that take no new property, such as a frozen one. */
const apart = new WeakMap<Request, AddressSource>();
const sourceOf = (request: Request) =>
  apart.get(request) ?? (request as Sourced)[SOURCE];

const CLIENT_REQUEST = Symbol.for("brickkit.core.clientRequest");

/**
 * Lets a call to another service (`useService`) count against the client of the
 * request that started it: `to` keeps the request apart from its own `request`.
 */
export function carryClientRequest(to: object, from: object | undefined): void {
  const request =
    (from as Record<symbol, Request | undefined> | undefined)?.[
      CLIENT_REQUEST
    ] ?? (from as { request?: Request } | undefined)?.request;
  if (request && sourceOf(request))
    (to as Record<symbol, Request>)[CLIENT_REQUEST] = request;
}

/** Tells rate limits where `request` came from: the socket server that holds its peer, and the app's `clientIp`. */
export function markAddressSource(
  request: Request,
  source: AddressSource,
): void {
  if (Object.isExtensible(request)) (request as Sourced)[SOURCE] = source;
  else apart.set(request, source);
}

const clientRequest = (ctx: { request?: Request }) =>
  (ctx as Record<symbol, Request | undefined>)[CLIENT_REQUEST] ?? ctx.request;

/** Whether the call came over HTTP: an in-process one, such as `action.run`, has no request that the app was handed. */
const isServed = (ctx: { request?: Request }): boolean => {
  const request = clientRequest(ctx);
  return request !== undefined && sourceOf(request) !== undefined;
};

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
  const request = clientRequest(ctx);
  const source = request && sourceOf(request);
  if (!request || !source) return undefined;
  const peer = source.server?.()?.requestIP(request)?.address;
  const ip: unknown = source.clientIp
    ? source.clientIp({ request, peer })
    : peer;
  if (ip !== undefined && (typeof ip !== "string" || ip === ""))
    throw new Error(
      `clientIp must return a non-empty string, or undefined when there is no address; it returned ${ip === "" ? "an empty string" : ip instanceof Promise ? "a promise (it must not be async)" : String(ip)}`,
    );
  return ip === undefined ? undefined : addressKey(ip);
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
      const [a, b, c, d] = group.split(".").map(Number);
      return [(a! << 8) | b!, (c! << 8) | d!];
    });
  const l = groups(left);
  const r = groups(right);
  const all = [...l, ...Array(8 - l.length - r.length).fill(0), ...r];
  // Mapped (::ffff:a.b.c.d) and translated (64:ff9b::a.b.c.d, RFC 6052) IPv4.
  const head6 = all.slice(0, 6).join(":");
  if (head6 === "0:0:0:0:0:65535" || head6 === "100:65435:0:0:0:0")
    return [all[6] >> 8, all[6] & 255, all[7] >> 8, all[7] & 255].join(".");
  return `${all
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/** The limits of an action's or endpoint's `rateLimit`, checked. */
function rateLimitsOf(config: {
  name: string;
  /** What owns the limit, for the error messages. Default `"Action"`. */
  kind?: string;
  rateLimit?: RateLimits | undefined;
}): readonly RateLimit[] | undefined {
  const kind = config.kind ?? "Action";
  const { rateLimit } = config;
  if (rateLimit === undefined) return undefined;
  const limits: readonly RateLimit[] = Array.isArray(rateLimit)
    ? rateLimit
    : [rateLimit];
  if (!limits.length)
    throw new Error(
      `${kind} '${config.name}': rateLimit is an empty list, which limits nothing. Give it at least one limit, or remove it.`,
    );
  for (const { per, max, windowMs, whenStorageDown } of limits)
    if (
      !(per === "actor" || per === "ip" || typeof per === "function") ||
      !(
        whenStorageDown === undefined ||
        whenStorageDown === "count" ||
        whenStorageDown === "reject"
      ) ||
      !Number.isSafeInteger(max) ||
      max < 1 ||
      !Number.isSafeInteger(windowMs) ||
      windowMs < 1
    )
      throw new Error(
        `${kind} '${config.name}': each rateLimit needs per ("actor", "ip" or a function), max and windowMs as positive integers, and whenStorageDown, if given, "count" or "reject"`,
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

/** The storage answered: note it, and leave memory counting once it has answered for `QUIET_MS`. */
function markHealthy(fallback: Fallback, now: number): void {
  fallback.healthySince ??= now;
  if (fallback.active && now - fallback.healthySince >= QUIET_MS) {
    fallback.active = false;
    console.warn(
      "[Brick-TS] Rate limits: storage is back; counting there again.",
    );
  }
}

function probe(
  storage: FrameworkStorage,
  fallback: Fallback,
  key: string,
  windowMs: number,
): void {
  const answered = Effect.map(Clock.currentTimeMillis, (now) =>
    markHealthy(fallback, now),
  );
  Effect.runFork(
    storage.increment(key, windowMs).pipe(
      Effect.flatMap(() => answered),
      Effect.catchTag("StorageUnavailableError", () =>
        Effect.sync(() => {
          fallback.healthySince = undefined;
        }),
      ),
      Effect.catchCause(() => answered),
    ),
  );
}

/** What a retrying client waits: the probe interval, in seconds. */
const UNAVAILABLE_RETRY_S = PROBE_MS / 1000;

/**
 * The 503 of a `reject` limit. It is answered without a log line and without
 * `onError`: the warning when the outage began says it once, and a refusal per
 * request on a busy route would flood both.
 */
const unavailable = (cause?: unknown) =>
  quietFailure(
    new BrickError({
      code: "SERVICE_UNAVAILABLE",
      message: "Rate limit storage is unavailable; retry later",
      status: 503,
      details: { retryAfterSeconds: UNAVAILABLE_RETRY_S },
      cause,
    }),
  );

/**
 * Counts one hit. While the storage is unavailable it counts in this process's
 * memory, probes it once a second, and goes back after it has answered for a
 * while. A `reject` call has no memory counter to keep apart, so it needs no
 * such wait: it fails with 503 until the probe is due, then tries the storage
 * itself and goes on using it as soon as it answers, whatever the traffic.
 */
export function increment(
  storage: FrameworkStorage,
  key: string,
  windowMs: number,
  reject: boolean,
): Effect.Effect<Counter, StorageError | BrickError> {
  return Effect.flatMap(Clock.currentTimeMillis, (now) => {
    const fallback = fallbacks.get(storage);
    // A `reject` call that tries the storage itself while the fallback is on.
    let trying = false;
    if (fallback) {
      if (fallback.active) {
        const due = now >= fallback.probeAt;
        if (reject) {
          if (fallback.healthySince === undefined) {
            if (!due) return Effect.fail(unavailable());
            fallback.probeAt = now + PROBE_MS;
          }
          trying = true;
        } else {
          if (due) {
            fallback.probeAt = now + PROBE_MS;
            probe(storage, fallback, key, windowMs);
          }
          return Effect.succeed(countInMemory(fallback, key, windowMs, now));
        }
      } else if (now >= fallback.sweepAt) {
        sweep(fallback, now);
        if (!fallback.counters.size) fallbacks.delete(storage);
      }
    }
    return storage.increment(key, windowMs).pipe(
      Effect.tap(() =>
        trying && fallback
          ? Effect.sync(() => markHealthy(fallback, now))
          : Effect.void,
      ),
      Effect.catchTag("StorageUnavailableError", (error) =>
        Effect.suspend(() => {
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
              `[Brick-TS] Rate limits: storage is unavailable (${error.message}); counting in this process's memory until it is back. A limit with whenStorageDown: "reject" refuses calls instead.`,
            );
          } else if (trying)
            Object.assign(current, {
              probeAt: now + PROBE_MS,
              healthySince: undefined,
            });
          return reject
            ? Effect.fail(unavailable(error))
            : Effect.succeed(countInMemory(current, key, windowMs, now));
        }),
      ),
    );
  });
}

const warnedWithoutAddress = new Set<string>();

/** Says once per owner that a `per: "ip"` limit does not count a request without an address. */
function warnWithoutAddress(owner: string): void {
  if (warnedWithoutAddress.has(owner)) return;
  warnedWithoutAddress.add(owner);
  console.warn(
    `[Brick-TS] Rate limits: ${owner} limits per "ip", but this request has no client address, so it is not limited. Serve it with Bun or Node's server, or give Brick.App({ clientIp }) to read the address from a header.`,
  );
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
 * Counts one call in each of `limits` that `mine` picks, and answers the seconds
 * until the window of the first one it is over, or `undefined` when it is within all.
 */
function countLimits(args: {
  limits: readonly RateLimit[];
  mine: (limit: RateLimit) => boolean;
  storage: FrameworkStorage;
  /** What the keys start with: whose limits these are. */
  scope: unknown[];
  input: unknown;
  ctx: any;
  identity: Identity | null;
  /** Names the owner in the one-time warning when a `per: "ip"` limit finds no address on a request. */
  owner: string;
}): Effect.Effect<number | undefined, StorageError | BrickError> {
  const { limits, mine, storage, scope, input, ctx, identity } = args;
  return Effect.gen(function* () {
    for (const [index, limit] of limits.entries()) {
      if (!mine(limit)) continue;
      const key = yield* Effect.sync(() => keyOf(limit, input, ctx, identity));
      if (!key) {
        if (limit.per === "ip" && isServed(ctx)) warnWithoutAddress(args.owner);
        continue;
      }
      const { count, expiresInMs } = yield* increment(
        storage,
        storageKey("rate-limit", [...scope, index, ...key]),
        limit.windowMs,
        limit.whenStorageDown === "reject",
      );
      if (count > limit.max) return Math.max(1, Math.ceil(expiresInMs / 1000));
    }
    return undefined;
  });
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
      `Service "${service.name}": action '${config.name}' limits per "actor", but no middleware of the service declares an identity. Add identity: (actor) => ({ id: actor.id }) to the middleware in Brick.Service("${service.name}", { middleware: [...] }).`,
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
      const retryAfterSeconds = yield* countLimits({
        limits,
        mine,
        storage,
        scope: [service.name, "action", config.name],
        owner: `action '${config.name}' of service "${service.name}"`,
        input: call.input,
        ctx: call.ctx,
        identity: yield* CurrentIdentity,
      });
      if (retryAfterSeconds !== undefined)
        return yield* new RateLimited({
          message: `Too many calls to '${config.name}'; retry in ${retryAfterSeconds} s`,
          details: { retryAfterSeconds },
        });
      return yield* next(call);
    });
  return {
    before: stage("rateLimit", ({ per }) => per !== "actor"),
    after: stage("rateLimitActor", ({ per }) => per === "actor"),
  };
}

/**
 * The check of an endpoint with `rateLimit`: it counts the request in each
 * limit's window, before the body is read, and answers the seconds to retry
 * when it is over one. The server turns that into `onRateLimited`'s response, or
 * the same `RATE_LIMITED` (429) and `Retry-After` an action answers.
 *
 * @throws When a limit is not valid, or is `per: "actor"`: it counts before the endpoint's middleware, so it has no identity.
 */
export function endpointRateLimit(
  def: { method: string; path: string; rateLimit?: RateLimits | undefined },
  storage: KeyValueStorage | undefined,
):
  | ((call: {
      input: EndpointLimitInput;
      ctx: EndpointLimitContext;
    }) => Effect.Effect<number | undefined, StorageError | BrickError>)
  | undefined {
  const name = `${def.method} ${def.path}`;
  const limits = rateLimitsOf({
    name,
    kind: "Endpoint",
    rateLimit: def.rateLimit,
  });
  if (!limits) return undefined;
  if (limits.some(({ per }) => per === "actor"))
    throw new Error(
      `Endpoint '${name}' limits per "actor", but an endpoint's limit counts before its middleware runs, so it has no actor. Limit per "ip", or give per a function that reads the request.`,
    );
  return (call) =>
    Effect.flatMap(
      requireStorage(
        { storage },
        `Endpoint '${name}', which declares rateLimit,`,
      ),
      (frameworkStorage) =>
        countLimits({
          limits,
          mine: () => true,
          storage: frameworkStorage,
          scope: ["endpoint", name],
          owner: `endpoint '${name}'`,
          ...call,
          identity: null,
        }),
    );
}
