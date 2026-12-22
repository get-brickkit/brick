import { rejectRemoved } from "./guard";
import type { ErrorCheck, ErrorClasses } from "./errors";
import { Cause, Effect, Schema } from "effect";
import {
  createAction,
  invalid,
  runStages,
  stagesOf,
  type ActionConfigBase,
  type ActionHost,
  type ActionParams,
  type AnyAction,
  type AnyActionConfig,
  type AnySchema,
  type Stage,
} from "./action";
import { defaultLogger, inCall, type CallContext } from "./context";
import { handler, type Handled, type Yielded } from "./handler";
import { checkBodyLimit, payloadTooLarge, readCapped } from "./body-limit";
import {
  BadRequest,
  BrickError,
  Conflict,
  Unauthorized,
  normalizeFailures,
} from "./errors";
import { requireStorage, storageKey } from "./storage";
import { ConfigProblem, configsOf, holdConfigs } from "./config";
import { recordWebhook } from "./telemetry";
import { SecretLookupFailed } from "./webhook-verifiers";
import type { AuditOptions } from "./audit";
import { isObjectSchema } from "./routes";
import type { RateLimits } from "./rate-limit";

/** What a verifier sees of a delivery. */
export interface WebhookRequest {
  /** The body exactly as it arrived. */
  readonly rawBody: Uint8Array;
  readonly headers: Headers;
  readonly url: string;
  readonly method: string;
  /** The path parameters of an `absolutePath` such as `/hooks/:tenant`, decoded: `{ tenant: "acme" }`. Empty for a path without any. */
  readonly params: Readonly<Record<string, string>>;
}

/**
 * Decides whether the provider sent a delivery. `false`, a failure or a defect
 * refuses it (401); `true` accepts; `{ eventId }` accepts and names the event.
 * Set `suppliesEventId` on a verifier that always returns one, so a webhook
 * needs no `eventId` option.
 */
export type WebhookVerifier<R = never> = ((
  request: WebhookRequest,
) => Effect.Effect<boolean | { eventId: string | number }, unknown, R>) & {
  suppliesEventId?: true;
  /** Set on a verifier that signs the body (a GET has none, so it cannot serve one). */
  signsBody?: true;
};

/** What `verify` takes: a `WebhookVerifier`, or a generator function with the same result. */
export type WebhookVerifierInput<R = never, Y extends Yielded = never> =
  | WebhookVerifier<R>
  | (((
      request: WebhookRequest,
    ) => Generator<Y, boolean | { eventId: string | number }, never>) &
      Pick<WebhookVerifier, "suppliesEventId" | "signsBody">);

type InputOf<S> = S extends AnySchema ? S["Type"] : undefined;

/** What `service.webhook` takes. */
export interface WebhookConfig<
  TInput extends AnySchema,
  TErrors extends ErrorClasses,
  TCtx,
  A,
  E,
  R,
  G extends Yielded = never,
  V = never,
  VG extends Yielded = never,
> extends Pick<
  ActionConfigBase<TInput, undefined, TErrors>,
  "description" | "path" | "tags" | "errors"
> {
  /**
   * Its route is `<method> /api/<service>/<name>` (POST by default), as for an action,
   * or `/api/<service><path>` with a `path`, or `absolutePath` exactly.
   */
  readonly name: string;
  /**
   * Serve the webhook at exactly this path, under neither the app's prefix nor the
   * service's route, for a provider that registers a fixed URL: `"/webhooks/stripe"`.
   * It starts with `/`, with no empty segment, trailing slash, query or wildcard. The default route, and `path`, no longer serve it.
   * Brick's own routes (`/_brick`, `/_health`, the docs and OpenAPI paths) and any route another
   * action, webhook, socket or endpoint holds throw at startup.
   * A segment `:tenant` matches any value: `verify` and a secret lookup get it, decoded, as
   * `request.params.tenant`. It cannot be combined with `path`.
   */
  readonly absolutePath?: string;
  /** Default `"POST"`. With `"GET"` the input is the query string. */
  readonly method?: "POST" | "GET";
  /** Runs first, on the raw body. Nothing else runs until it accepts. */
  readonly verify: WebhookVerifierInput<V, VG>;
  /** The payload: JSON, or a form (`application/x-www-form-urlencoded`). Properties it does not declare are dropped. */
  readonly input: TInput;
  /**
   * The delivery's id, so one sent twice runs once: a non-empty string or a
   * safe integer (`7` and `"7"` are one id); anything else, `undefined`
   * included, is no id. Not needed when the verifier supplies one.
   */
  readonly eventId?: (args: {
    input: InputOf<TInput>;
    headers: Headers;
    url: string;
    method: string;
  }) => Handled<string | number | undefined, never, never, Effect.Effect<any>>;
  /** `false` runs every delivery, with no check for repeats. Else `ttlMs` is how long a handled id is remembered (default 7 days); the service's or the app's key-value storage remembers it. */
  readonly replay?: false | { readonly ttlMs?: number };
  /** Largest body accepted, in bytes (default 1 MiB). */
  readonly maxBodyBytes?: number;
  /** At most `max` deliveries per `windowMs`, per key, counted in the service's or the app's key-value storage. */
  readonly rateLimit?: RateLimits<InputOf<TInput>, TCtx>;
  /** The delivery's audit row when the service's database holds an audit table: written when the handler returns, not for a refused or repeated delivery or one whose handler fails. `false` leaves it out. */
  readonly audit?: false | AuditOptions<InputOf<TInput>, unknown>;
  /** What the provider is answered: the return value, which may be a `Response`; `{ ok: true }` for nothing. */
  readonly execute: (
    params: ActionParams<TInput, TCtx> & {
      /** `undefined` when `replay` is `false` and the delivery has no id. */
      readonly eventId: string | undefined;
      /** The body exactly as it arrived, the bytes `verify` checked. */
      readonly rawBody: Uint8Array;
    },
  ) => Handled<A, E, R, G> & ErrorCheck<E | Effect.Error<G>, TErrors>;
}

/** Whether an action was declared with `service.webhook`. */
export function isWebhook(action: object): boolean {
  return (action as { webhook?: unknown }).webhook !== undefined;
}

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_REPLAY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const IN_FLIGHT_CLAIM_MS = 5 * 60_000;
const HANDLED = "handled";

const eventIdFrom = (value: unknown): string | undefined =>
  Number.isSafeInteger(value)
    ? String(value)
    : typeof value === "string" && value
      ? value
      : undefined;

/** What `recordWebhook` says of a delivery: set as the delivery moves on, so a refusal says where it stopped. */
interface Delivery {
  outcome: string;
  eventId: string | undefined;
}

function fieldsOf(params: URLSearchParams): Record<string, unknown> {
  const grouped = new Map<string, string[]>();
  for (const [name, value] of params)
    grouped.set(name, [...(grouped.get(name) ?? []), value]);
  return Object.fromEntries(
    [...grouped].map(([name, values]) => [
      name,
      values.length > 1 ? values : values[0],
    ]),
  );
}

/** The payload of a delivery before its schema checks it, and how it arrived. */
function payloadOf(name: string, request: Request, rawBody: Uint8Array) {
  const text = new TextDecoder().decode(rawBody);
  const form =
    request.method === "GET"
      ? new URL(request.url).searchParams
      : /^application\/x-www-form-urlencoded/i.test(
            request.headers.get("content-type") ?? "",
          )
        ? new URLSearchParams(text)
        : undefined;
  if (form)
    return Effect.succeed({ input: fieldsOf(form), wire: "query" as const });
  if (!text) return Effect.succeed({ input: undefined, wire: "json" as const });
  try {
    return Effect.succeed({ input: JSON.parse(text), wire: "json" as const });
  } catch {
    return Effect.fail(
      invalid(name, "input", [{ path: "", message: "Body is not valid JSON" }]),
    );
  }
}

/**
 * Throws on a declaration a webhook cannot run with.
 */
function check(service: string, config: any, hasReplay: boolean): void {
  const where = `Service "${service}": webhook '${config?.name}'`;
  if (typeof config?.verify !== "function")
    throw new Error(
      `${where} needs verify: a verifier such as hmacSignature({ secret, header }), standardWebhooks({ secret }) or twilioSignature({ authToken, url }), or your own (request) => Effect<boolean>. A webhook cannot run without one.`,
    );
  if (!Schema.isSchema(config.input))
    throw new Error(
      `${where} needs input: the schema of the payload, such as Schema.Struct({ ... }).`,
    );
  if (config.method !== undefined && !["POST", "GET"].includes(config.method))
    throw new Error(`${where}: method must be "POST" or "GET".`);
  if (config.method === "GET" && config.verify.signsBody)
    throw new Error(
      `${where}: method "GET" has no body, and this verifier signs the body, so it would accept one signature for every query. Use twilioSignature (it signs the URL) or a verifier of your own, or method "POST".`,
    );
  rejectRemoved(where, config, ["authorize"]);
  if (config.absolutePath !== undefined) {
    const at = config.absolutePath;
    // Each segment is a plain name or `:param`: no empty one (`//`, a trailing `/`, `/:`), no `.` or `..`.
    const shaped =
      typeof at === "string" &&
      at.startsWith("/") &&
      at
        .slice(1)
        .split("/")
        .every(
          (segment) =>
            /^(:[A-Za-z0-9_]+|[A-Za-z0-9._~-]+)$/.test(segment) &&
            segment !== "." &&
            segment !== "..",
        );
    if (!shaped)
      throw new Error(
        `${where}: absolutePath must be a path that starts with "/", such as "/webhooks/stripe" or "/hooks/:tenant". Each segment is a name of letters, digits and . _ ~ - , or :name; none is empty, so there is no "//", no trailing "/" and no bare ":". It has no query, fragment, wildcard or space.`,
      );
    if (at === "/_brick" || at.startsWith("/_brick/"))
      throw new Error(
        `${where}: absolutePath "${at}" is under /_brick, which Brick keeps for its own routes.`,
      );
    if (config.path !== undefined)
      throw new Error(
        `${where}: path and absolutePath cannot both be set. path is relative to the service's route; absolutePath is the whole path.`,
      );
  }
  for (const option of ["guard", "output"])
    if (config[option] !== undefined)
      throw new Error(
        `${where}: ${option} is not an option of a webhook, and would be ignored. verify is the check.`,
      );
  checkBodyLimit(where, config.maxBodyBytes);
  const ttlMs = config.replay?.ttlMs;
  if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs < 1))
    throw new Error(`${where}: replay.ttlMs must be a positive integer.`);
  if (hasReplay && !config.eventId && !config.verify.suppliesEventId)
    throw new Error(
      `${where} has no event id to tell deliveries apart by, so a delivery sent twice would run twice. Add eventId: ({ input }) => Effect.succeed(input.id), reading an id from a field of the signed payload (an id from a header the signature does not cover only removes accidental duplicates: anyone who captured a delivery can resend it with another id), use a verifier that supplies one (standardWebhooks), or set replay: false to run every delivery.`,
    );
}

/**
 * Declare a webhook on a service: a route a provider calls. The delivery's raw
 * body is verified before anything else runs, then parsed and checked against
 * `input`, then claimed by its event id so a repeat is not run twice, then the
 * service's context, rate limits and `execute` run. Answers 401 for a refused
 * delivery, 413 over `maxBodyBytes`, 400 for a bad payload or no event id,
 * 409 while another delivery of the event is being handled, and 503 when the
 * storage cannot say.
 */
export function createWebhook(
  host: ActionHost,
  config: {
    name: string;
    method?: "POST" | "GET";
    absolutePath?: string;
    verify: WebhookVerifierInput<any, any>;
    eventId?: WebhookConfig<any, any, any, any, any, any>["eventId"];
    replay?: false | { ttlMs?: number };
    maxBodyBytes?: number;
    errors?: ErrorClasses;
    execute: AnyActionConfig["execute"];
  } & Pick<AnyActionConfig, "input" | "rateLimit" | "audit">,
): AnyAction {
  const hasReplay = config.replay !== false;
  check(host.name, config, hasReplay);
  const {
    verify: verifyConfig,
    absolutePath,
    eventId: eventIdConfig,
    replay,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    ...declared
  } = config;
  const ttlMs =
    replay === false ? undefined : (replay?.ttlMs ?? DEFAULT_REPLAY_TTL_MS);
  const actionConfig = {
    ...declared,
    method: config.method ?? "POST",
    // verify is its check: the service's middleware never runs for a provider.
    public: true,
    // A provider's payload carries fields the webhook does not declare: they are dropped, not refused.
    strict: false,
  } as AnyActionConfig;
  const base = createAction(host, actionConfig);
  const stages = stagesOf(actionConfig, host);
  const inputAt = stages.findIndex((stage) => stage.name === "input");
  const beforeClaim = stages.slice(0, inputAt + 1);
  const rest = stages.slice(inputAt + 1);
  const { name } = config;
  const verify = handler(`${host.name}.${name}.verify`, verifyConfig);
  const eventIdOf =
    eventIdConfig && handler(`${host.name}.${name}.eventId`, eventIdConfig);

  const verified = (request: WebhookRequest, delivery: Delivery) =>
    verify(request).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.succeed(false);
        const error = Cause.squash(cause);
        // The app has no secret to check with: its mistake, not a bad signature.
        if (error instanceof ConfigProblem) return Effect.die(error);
        // A lookup that failed is not a bad signature: 503, so the provider retries.
        const lookup = error instanceof SecretLookupFailed;
        return Effect.logWarning(
          lookup
            ? "A webhook's secret lookup failed, so its delivery was answered 503"
            : "A webhook verifier threw, so its delivery was refused",
          {
            service: host.name,
            webhook: name,
            error: lookup
              ? error.kind
              : (error?.constructor?.name ?? "unknown"),
          },
        ).pipe(
          Effect.andThen(
            lookup
              ? Effect.suspend(() => {
                  delivery.outcome = "lookup_failed";
                  return Effect.fail(
                    new BrickError({
                      code: "SERVICE_UNAVAILABLE",
                      message:
                        "Webhook verification is unavailable; retry later",
                      status: 503,
                    }),
                  );
                })
              : Effect.succeed(false as const),
          ),
        );
      }),
    );

  const claim = (
    request: Request,
    given: string | undefined,
    callContext: CallContext,
    delivery: Delivery,
  ): Stage => ({
    name: "replay",
    run: (call, next) =>
      Effect.gen(function* () {
        delivery.outcome = "failed";
        const eventId =
          given ??
          eventIdFrom(
            yield* (
              eventIdOf?.({
                input: call.input,
                headers: request.headers,
                url: request.url,
                method: request.method,
              }) ?? Effect.succeed(undefined)
            ),
          );
        delivery.eventId = eventId;
        if (ttlMs === undefined) return yield* next({ ...call, eventId });
        const storage = yield* requireStorage(
          host,
          `Webhook '${name}' of service "${host.name}", which remembers the events it has handled,`,
        );
        if (!eventId) {
          delivery.outcome = "no_event_id";
          return yield* new BadRequest({
            message: "The delivery has no event id",
          });
        }
        const key = storageKey("webhook", [host.name, name, eventId]);
        const mine = `pending:${crypto.randomUUID()}`;
        const release = storage.compareAndDelete(key, mine).pipe(Effect.ignore);
        const claimed = yield* storage
          .putIfAbsent(key, mine, IN_FLIGHT_CLAIM_MS)
          .pipe(
            Effect.catchTag("StorageUnavailableError", (cause) =>
              Effect.andThen(
                release,
                Effect.suspend(() => {
                  delivery.outcome = "unavailable";
                  return Effect.fail(
                    new BrickError({
                      code: "SERVICE_UNAVAILABLE",
                      message: "Webhook storage is unavailable; retry later",
                      status: 503,
                      details: cause.message,
                    }),
                  );
                }),
              ),
            ),
          );
        if (!claimed.stored) {
          if (claimed.value === HANDLED) {
            delivery.outcome = "duplicate";
            return { duplicate: true };
          }
          delivery.outcome = "in_flight";
          return yield* new Conflict({
            message:
              "Another delivery of this event is being handled; retry later",
          });
        }
        // The marker expires, so renew it while the handler runs: a slow one must not lose its claim to a retry.
        // Only while it is ours or free: after a storage outage another delivery may hold it, or have handled the event.
        const renew = Effect.forever(
          Effect.sleep(IN_FLIGHT_CLAIM_MS / 3).pipe(
            Effect.andThen(storage.putIfAbsent(key, mine, IN_FLIGHT_CLAIM_MS)),
            Effect.flatMap(({ stored, value }) =>
              !stored && value === mine
                ? storage.put(key, mine, IN_FLIGHT_CLAIM_MS)
                : Effect.void,
            ),
            Effect.ignore,
          ),
        );
        const result = yield* next({ ...call, eventId }).pipe(
          Effect.raceFirst(renew),
          Effect.onError(() => release),
        );
        if (result instanceof Response && result.status >= 400) yield* release;
        else
          yield* storage
            .put(key, HANDLED, ttlMs)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "Webhook handled, but its id was not recorded; a retry may run it again",
                  Cause.pretty(cause),
                ),
              ),
            );
        return result;
      }),
  });

  const deliver = (
    request: Request,
    callContext: CallContext,
    params: Readonly<Record<string, string>> = {},
  ) => {
    const delivery: Delivery = { outcome: "failed", eventId: undefined };
    return Effect.gen(function* () {
      const rawBody = yield* Effect.promise(() =>
        readCapped(request, maxBodyBytes),
      );
      if (!rawBody) {
        delivery.outcome = "too_large";
        return yield* payloadTooLarge(maxBodyBytes);
      }
      const verdict = yield* verified(
        {
          rawBody,
          headers: request.headers,
          url: request.url,
          method: request.method,
          params,
        },
        delivery,
      );
      const given = eventIdFrom(
        typeof verdict === "object" ? verdict.eventId : undefined,
      );
      if (verdict !== true && !given) {
        delivery.outcome = "refused";
        return yield* new Unauthorized({
          message: "Webhook verification failed",
        });
      }
      delivery.eventId = given;
      delivery.outcome = "invalid";
      const { input, wire } = yield* payloadOf(name, request, rawBody);
      const result = yield* runStages(
        [
          ...beforeClaim,
          claim(request, given, callContext, delivery),
          {
            name: "context",
            run: (call, next) =>
              Effect.flatMap(host.resolveContext(callContext), (ctx) =>
                next({ ...call, ctx }),
              ),
          },
          ...rest,
        ],
        {
          input:
            input === undefined && isObjectSchema(config.input) ? {} : input,
          ctx: undefined,
          wire,
          rawBody,
        },
      );
      if (delivery.outcome === "failed")
        delivery.outcome =
          result instanceof Response && result.status >= 400
            ? "failed"
            : "processed";
      return result === undefined ? { ok: true } : result;
    }).pipe(
      (effect) => inCall(callContext, effect),
      normalizeFailures({
        logger: defaultLogger,
        requestId: callContext.requestId,
      }),
      Effect.ensuring(
        Effect.suspend(() =>
          recordWebhook(name, delivery.eventId, delivery.outcome),
        ),
      ),
    );
  };

  const webhook = {
    ...base,
    webhook: {
      maxBodyBytes,
      replay: ttlMs === undefined ? false : { ttlMs },
      ...(absolutePath !== undefined && { absolutePath }),
    },
    deliver,
  } as AnyAction;
  return holdConfigs(webhook, configsOf(verifyConfig));
}
