import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Setting } from "@brickkit/core";
import {
  formFields,
  type Handled,
  holdConfigs,
  readSetting,
  type Yielded,
} from "@brickkit/core/part";
import { Cause, Clock, Effect, Redacted } from "effect";
import type { WebhookRequest, WebhookVerifier } from "./webhook";

type SecretInput = Setting | Redacted.Redacted<string>;
/** What a secret lookup finds: one secret, several, or `undefined` for none (the delivery is refused). */
type Found = SecretInput | readonly SecretInput[] | undefined;
/**
 * A secret looked up for each delivery, such as a tenant's from the database.
 * It receives the delivery as the verifier does, may `yield*` the app's
 * services, and returns the secret (or several), `undefined` when there is
 * none. Return a `Redacted` so the value stays out of logs. A lookup that
 * finds none (`undefined`, or `null`) refuses the delivery with the same 401 a
 * bad signature gets. A lookup that fails, throws or dies answers 503, so the
 * provider retries; the log and the `webhook.secret` span name only the error's
 * class. `request.params` holds the path's parameters. It runs before the
 * signature is checked, on a body not yet trusted: keep it one cheap keyed read.
 */
export type WebhookSecretLookup<R = never, Y extends Yielded = never> = (
  request: WebhookRequest,
) => Handled<Found, unknown, R, Y>;
/** One secret, or several so a secret can be rotated: any one that verifies accepts. A `Redacted` keeps it out of logs. A `Config` such as `Config.Redacted("STRIPE_WEBHOOK_SECRET")` is read from the app's `ConfigProvider`, and checked when the app starts. A function looks it up per delivery. */
export type WebhookSecret<R = never, Y extends Yielded = never> =
  | SecretInput
  | readonly SecretInput[]
  | WebhookSecretLookup<R, Y>;

const listOf = (
  secret: SecretInput | readonly SecretInput[],
): readonly SecretInput[] =>
  Array.isArray(secret) ? secret : [secret as SecretInput];

const valuesOf = (secret: SecretInput | readonly SecretInput[]) =>
  Effect.flatMap(
    Effect.forEach(listOf(secret), (item) => readSetting(item)),
    (values) =>
      !values.length || values.some((value) => !value.trim())
        ? Effect.die(new Error("A webhook secret is empty"))
        : Effect.succeed(values),
  );

/** Notes the `Config`s of a verifier's secrets, which the app checks when it starts. */
const holding = <T extends object>(
  secret: WebhookSecret<any, any>,
  verify: T,
): T => holdConfigs(verify, typeof secret === "function" ? [] : listOf(secret));

// Another copy of this package may have made the verifier: its failure is known by this mark, not by its class.
const LOOKUP_FAILED = Symbol.for("brickkit.core.secret-lookup-failed");

/** Whether `error` says that a secret lookup failed. */
export const isLookupFailure = (error: unknown): error is SecretLookupFailed =>
  (error as { [LOOKUP_FAILED]?: true } | null | undefined)?.[LOOKUP_FAILED] ===
  true;

/** A secret lookup failed (an Effect failure, a throw or a defect): the webhook answers 503. Carries the error's class or tag, never its message. */
class SecretLookupFailed extends Error {
  override readonly name = "SecretLookupFailed";
  readonly [LOOKUP_FAILED] = true;
  constructor(readonly kind: string) {
    super(`The secret lookup failed (${kind})`);
  }
}

const kindOf = (error: unknown): string =>
  (error as { _tag?: unknown } | null)?._tag?.toString() ??
  (error as object | null | undefined)?.constructor?.name ??
  typeof error;

/**
 * How a verifier gets its secrets for a delivery: `undefined` when a lookup
 * found none. A fixed secret fails with a `ConfigProblem` when its `Config` cannot be read. The lookup
 * runs in a `webhook.secret` span, and what fails inside it is replaced by a
 * `SecretLookupFailed` before the span ends, so no trace holds the lookup's
 * message, stack or cause.
 */
function secretsOf<R, Y extends Yielded>(
  secret: WebhookSecret<R, Y>,
): (
  request: WebhookRequest,
) => Effect.Effect<string[] | undefined, unknown, R | Effect.Services<Y>> {
  if (typeof secret !== "function") return () => valuesOf(secret);
  return Effect.fn("webhook.secret")(function* (request: WebhookRequest) {
    const result = secret(request);
    // A generator body runs here, under the span, as `Effect.fn` runs any iterator.
    const effect = (
      Effect.isEffect(result) ? result : Effect.gen(() => result as never)
    ) as Effect.Effect<Found, unknown, R | Effect.Services<Y>>;
    // Replaced inside the span, so the span records the class and nothing else.
    return yield* Effect.flatMap(effect, (found) =>
      found == null ? Effect.succeed(undefined) : valuesOf(found),
    ).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.fail(new SecretLookupFailed(kindOf(Cause.squash(cause)))),
      ),
    );
  });
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const hasBody = (method: string) => method === "POST";

/** A lookup that finds no secret still pays one HMAC over the signed bytes, so timing does not tell an unknown tenant from a wrong signature. */
function refuseUnknown(data: Uint8Array | string, algorithm = "sha256"): false {
  createHmac(algorithm, "brick-no-such-secret").update(data).digest();
  return false;
}

function matchesAnyWithoutShortCircuit(
  given: string,
  candidates: string[],
): boolean {
  let found = false;
  for (const candidate of candidates) found = same(given, candidate) || found;
  return found;
}

export interface HmacSignatureOptions<R = never, Y extends Yielded = never> {
  /** The secret the provider signs with; a list accepts any of them, to rotate; a function looks it up per delivery. */
  secret: WebhookSecret<R, Y>;
  /** The header that carries the signature, such as `x-hub-signature-256`. */
  header: string;
  /** What the header puts before the signature, such as `sha256=`. A header without it is refused. */
  prefix?: string;
  /** Default `"sha256"`. */
  algorithm?: "sha1" | "sha256" | "sha384" | "sha512";
  /** How the signature is written in the header: default `"hex"`. */
  encoding?: "hex" | "base64";
}

/**
 * Verifies an HMAC of the raw body, compared in constant time with a header.
 * It signs the body alone and checks no timestamp. Give the webhook an
 * `eventId`: it stops a replayed capture only when it comes from the signed body.
 *
 * @example
 * verify: hmacSignature({ secret: hookSecret, header: "x-hub-signature-256", prefix: "sha256=" })
 */
export function hmacSignature<R = never, Y extends Yielded = never>(
  options: HmacSignatureOptions<R, Y>,
): WebhookVerifier<R | Effect.Services<Y>> {
  const {
    header,
    prefix = "",
    algorithm = "sha256",
    encoding = "hex",
  } = options;
  const secrets = secretsOf(options.secret);
  const verify: WebhookVerifier<R | Effect.Services<Y>> = (request) =>
    Effect.gen(function* () {
      const { rawBody, headers, method } = request;
      if (!hasBody(method)) return false;
      const value = headers.get(header);
      if (value === null || !value.startsWith(prefix)) return false;
      const given = value.slice(prefix.length);
      const found = yield* secrets(request);
      if (!found) return refuseUnknown(rawBody, algorithm);
      const expected = found.map((secret) =>
        createHmac(algorithm, secret).update(rawBody).digest(encoding),
      );
      return matchesAnyWithoutShortCircuit(
        encoding === "hex" ? given.toLowerCase() : given,
        expected,
      );
    });
  return holding(
    options.secret,
    Object.assign(verify, { signsBody: true as const }),
  );
}

function keyOf(secret: string): Buffer {
  const encoded = secret.trim().replace(/^whsec_/, "");
  const key = /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
    ? Buffer.from(encoded, "base64")
    : Buffer.alloc(0);
  if (!key.length)
    throw new Error("A Standard Webhooks secret is not base64, or is empty");
  return key;
}

/** NaN or Infinity would turn the timestamp check off, and with it replay protection. */
function toleranceOf(toleranceMs = 5 * 60_000): number {
  if (!Number.isFinite(toleranceMs) || toleranceMs <= 0)
    throw new Error(
      `toleranceMs must be a finite number above 0, got ${toleranceMs}`,
    );
  return toleranceMs;
}

export interface StandardWebhooksOptions<R = never, Y extends Yielded = never> {
  /** The `whsec_…` secret; a list accepts any of them, to rotate; a function looks it up per delivery. */
  secret: WebhookSecret<R, Y>;
  /** How far the timestamp may be from now on the Effect `Clock`, either way. Default 5 minutes. */
  toleranceMs?: number;
}

/**
 * Verifies the Standard Webhooks scheme (standardwebhooks.com): a base64
 * HMAC-SHA256 of `id.timestamp.body` in `webhook-signature`, as `v1,<signature>`
 * entries separated by spaces, with the timestamp in `webhook-timestamp`.
 * Svix's `svix-id`, `svix-timestamp` and `svix-signature` are read the same way.
 * The id header is the event id, so the webhook needs no `eventId`.
 *
 * @example
 * verify: standardWebhooks({ secret: billingSecret })
 */
export function standardWebhooks<R = never, Y extends Yielded = never>(
  options: StandardWebhooksOptions<R, Y>,
): WebhookVerifier<R | Effect.Services<Y>> {
  const toleranceMs = toleranceOf(options.toleranceMs);
  const secrets = secretsOf(options.secret);
  const verify: WebhookVerifier<R | Effect.Services<Y>> = (request) =>
    Effect.gen(function* () {
      const { rawBody, headers, method } = request;
      const now = yield* Clock.currentTimeMillis;
      if (!hasBody(method)) return false;
      const header = (name: string) =>
        headers.get(`webhook-${name}`) ?? headers.get(`svix-${name}`);
      const id = header("id");
      const timestamp = header("timestamp");
      const signatures = header("signature");
      if (!id || !timestamp || !signatures || !/^\d{1,15}$/.test(timestamp))
        return false;
      if (Math.abs(now - Number(timestamp) * 1000) > toleranceMs) return false;
      const signed = Buffer.concat([
        Buffer.from(`${id}.${timestamp}.`),
        rawBody,
      ]);
      const found = yield* secrets(request);
      if (!found) return refuseUnknown(signed);
      const expected = found.map((secret) =>
        createHmac("sha256", keyOf(secret)).update(signed).digest("base64"),
      );
      let ok = false;
      for (const entry of signatures.split(" ")) {
        // Only `v1` is symmetric; other versions (`v1a`) are not ours to check.
        const [version, signature] = entry.split(",");
        if (version === "v1" && signature)
          ok = matchesAnyWithoutShortCircuit(signature, expected) || ok;
      }
      return ok ? { eventId: id } : false;
    });
  return holding(
    options.secret,
    Object.assign(verify, {
      suppliesEventId: true as const,
      signsBody: true as const,
    }),
  );
}

export interface StripeSignatureOptions<R = never, Y extends Yielded = never> {
  /** The endpoint's `whsec_…` signing secret; a list accepts any of them, to rotate; a function looks it up per delivery. */
  secret: WebhookSecret<R, Y>;
  /** How far the timestamp may be from now on the Effect `Clock`, either way. Default 5 minutes, as Stripe's libraries use. */
  toleranceMs?: number;
}

/**
 * Verifies Stripe's `Stripe-Signature` header, `t=<timestamp>,v1=<signature>`:
 * a hex HMAC-SHA256 of `<timestamp>.<body>`, keyed with the signing secret.
 * Any one `v1` entry may match, as Stripe sends one per active secret; `v0`
 * and other entries are ignored. It supplies no event id: give the webhook
 * `eventId: ({ input }) => Effect.succeed(input.id)`, the signed event id.
 *
 * @example
 * verify: stripeSignature({ secret: stripeWebhookSecret })
 */
export function stripeSignature<R = never, Y extends Yielded = never>(
  options: StripeSignatureOptions<R, Y>,
): WebhookVerifier<R | Effect.Services<Y>> {
  const toleranceMs = toleranceOf(options.toleranceMs);
  const secrets = secretsOf(options.secret);
  const verify: WebhookVerifier<R | Effect.Services<Y>> = (request) =>
    Effect.gen(function* () {
      const { rawBody, headers, method } = request;
      const now = yield* Clock.currentTimeMillis;
      if (!hasBody(method)) return false;
      let timestamp: string | undefined;
      const signatures: string[] = [];
      for (const entry of headers.get("stripe-signature")?.split(",") ?? []) {
        const at = entry.indexOf("=");
        const key = entry.slice(0, at).trim();
        const value = entry.slice(at + 1).trim();
        if (key === "t") timestamp = value;
        else if (key === "v1" && value) signatures.push(value.toLowerCase());
      }
      if (!timestamp || !/^\d{1,15}$/.test(timestamp) || !signatures.length)
        return false;
      if (Math.abs(now - Number(timestamp) * 1000) > toleranceMs) return false;
      const signed = Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]);
      const found = yield* secrets(request);
      if (!found) return refuseUnknown(signed);
      const expected = found.map((secret) =>
        createHmac("sha256", secret).update(signed).digest("hex"),
      );
      let ok = false;
      for (const signature of signatures)
        ok = matchesAnyWithoutShortCircuit(signature, expected) || ok;
      return ok;
    });
  return holding(
    options.secret,
    Object.assign(verify, { signsBody: true as const }),
  );
}

export interface TwilioSignatureOptions<R = never, Y extends Yielded = never> {
  /** The account's auth token; a list accepts any of them, to rotate; a function looks it up per delivery. */
  authToken: WebhookSecret<R, Y>;
  /**
   * The URL Twilio called, exactly as Twilio signed it (the scheme, host,
   * path and query). The server cannot know it behind a proxy, so the app says.
   * Twilio drops the port from the URL it signs for HTTPS voice callbacks.
   */
  url: string | ((request: WebhookRequest) => Effect.Effect<string>);
}

/**
 * Verifies Twilio's `X-Twilio-Signature`: a base64 HMAC-SHA1, keyed with the
 * auth token, of the URL followed by the form parameters sorted by name, each
 * as name and value. For a JSON body, Twilio signs the URL alone and puts the
 * body's SHA-256 (hex) in its `bodySHA256` query parameter, which is checked
 * against the body. For a GET, it signs the URL alone, and a request whose
 * query is not the signed URL's is refused. It supplies no event id: give the
 * webhook an `eventId`.
 *
 * @example
 * verify: twilioSignature({ authToken, url: "https://api.example.com/api/telephony/voice-status" })
 */
export function twilioSignature<R = never, Y extends Yielded = never>(
  options: TwilioSignatureOptions<R, Y>,
): WebhookVerifier<R | Effect.Services<Y>> {
  const tokens = secretsOf(options.authToken);
  const verify: WebhookVerifier<R | Effect.Services<Y>> = (request) =>
    Effect.gen(function* () {
      const given = request.headers.get("x-twilio-signature");
      if (!given) return false;
      const url =
        typeof options.url === "string"
          ? options.url
          : yield* options.url(request);
      if (
        request.method !== "POST" &&
        new URL(url).search !== new URL(request.url).search
      )
        return false;
      const found = yield* tokens(request);
      if (!found) return refuseUnknown(url, "sha1");
      let signed = url;
      const claimed = new URL(url).searchParams.get("bodySHA256");
      // A signed bodySHA256 binds the body whatever content-type the delivery claims.
      if (
        request.headers.get("content-type")?.includes("json") ||
        (request.method === "POST" && claimed !== null)
      ) {
        const actual = createHash("sha256")
          .update(request.rawBody)
          .digest("hex");
        if (!claimed || !same(claimed.toLowerCase(), actual)) return false;
      } else if (request.method === "POST") {
        const form = new URLSearchParams(
          Buffer.from(request.rawBody).toString(),
        );
        const fields = formFields(form);
        for (const name of [...fields.keys()].sort())
          // As Twilio's own libraries do: a repeated name adds each distinct value, sorted.
          for (const value of [...new Set(fields.get(name))].sort())
            signed += name + value;
      }
      return matchesAnyWithoutShortCircuit(
        given,
        found.map((token) =>
          createHmac("sha1", token).update(signed).digest("base64"),
        ),
      );
    });
  return holding(options.authToken, verify);
}
