import type { HttpMethod } from "./http";
import type { ActionExecutionError } from "./errors";
// The names match the wire's `name` field. Import as an alias next to the server's `ValidationError`.
export { ActionExecutionError, ValidationError } from "./errors";
export type { ValidationErrorItem } from "./errors";
import { decodeError, type StandardErrorCode } from "./protocol";
import { connectSocket } from "./socket";
import { kebabCase } from "./kebab";
import { DEFAULT_PREFIX, inputSource } from "./routes";
import type {
  BrickClientSocket,
  BrickSocketClient,
  BrickSocketConnectOptions,
} from "./socket-types";
export { BrickSocketError } from "./socket-types";
export { kebabCase };
export { STANDARD_ERRORS, isControlEvent } from "./protocol";
// For the dev dashboard page, which reads traces in the browser.
export { SPAN, ATTR } from "./telemetry-names";
export type {
  BrickClientSocket,
  BrickSocketClient,
  BrickSocketConnectOptions,
  BrickSocketHandlerError,
  BrickSocketReconnectOptions,
  BrickSocketSender,
  BrickSocketStatus,
  SocketEventArgs,
} from "./socket-types";

/** What `createBrickClient` takes. */
export interface BrickClientOptions {
  /** Server origin, e.g. `"http://localhost:4000"`. No trailing slash required. */
  baseUrl: string;
  /**
   * Route prefix the server was mounted with (default `"/api"`).
   * Must match the `prefix` passed to `Brick.App({ prefix })`.
   */
  prefix?: string;
  /**
   * Default headers sent with every call (e.g. an `Authorization` bearer).
   * A thunk is re-evaluated per call, so rotated tokens stay fresh.
   */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  /** `fetch` implementation. Defaults to `globalThis.fetch`. */
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Default signal applied to every call (per-call `signal` wins). */
  signal?: AbortSignal;
  /** Default per-call timeout in milliseconds (per-call `timeoutMs` wins). */
  timeoutMs?: number;
  /**
   * Browser-safe route metadata from the generated contract.
   * Required for custom methods/paths and plugin routes. Without a contract,
   * calls use POST and service/action names inferred from namespace keys.
   */
  contract?: Record<string, any>;
}

/** Browser-safe action metadata from the generated contract. */
export interface BrickClientAction<
  TInput = unknown,
  TOutput = unknown,
  TErrors = {},
> {
  kind: "action";
  name: string;
  serviceName: string;
  /** Owning plugin descriptor name for plugin actions (e.g. `@brickkit/core/crud`). */
  plugin?: string;
  /** Owning resource name for resource actions (e.g. `page`). */
  resource?: string;
  config: { path: string; method: HttpMethod };
  /** Type information only; never emitted at runtime. */
  readonly __types?: { input: TInput; output: TOutput; errors: TErrors };
}

export interface BrickCallOptions {
  /** Extra headers merged over the client defaults for this call only, in any letter case. */
  headers?: Record<string, string>;
  /** Abort signal for this call only. Never wrapped: aborts reject with `AbortError`. */
  signal?: AbortSignal;
  /** Per-call timeout in milliseconds. Implemented with `AbortSignal.timeout`. */
  timeoutMs?: number;
}

/**
 * The request never received a meaningful server answer: DNS / connection
 * failure, a malformed body, or a 4xx response outside the declared contract
 * (no `code` and no `ValidationError` shape).
 */
export class BrickTransportError extends Error {
  readonly kind = "transport" as const;
  readonly status?: number;
  readonly url: string;
  readonly body?: unknown;
  override readonly cause?: unknown;

  constructor(
    message: string,
    opts: { status?: number; url: string; body?: unknown; cause?: unknown },
  ) {
    super(message);
    this.name = "BrickTransportError";
    this.status = opts.status;
    this.url = opts.url;
    this.body = opts.body;
    this.cause = opts.cause;
  }
}

/**
 * The server answered 5xx without a declared `code` / `ValidationError` shape,
 * i.e. an unexpected failure rather than a modelled domain error.
 */
export class BrickServerError extends Error {
  readonly kind = "server" as const;
  readonly status: number;
  readonly url: string;
  readonly body: unknown;

  constructor(
    message: string,
    opts: { status: number; url: string; body: unknown },
  ) {
    super(message);
    this.name = "BrickServerError";
    this.status = opts.status;
    this.url = opts.url;
    this.body = opts.body;
  }
}

/**
 * Whether an error from the typed client is a `BrickTransportError`: the request
 * got no meaningful answer from the server (a network failure, a body that was
 * not JSON, or a 4xx outside the declared contract).
 */
export function isBrickTransportError(
  err: unknown,
): err is BrickTransportError {
  return err instanceof BrickTransportError;
}

/**
 * Whether an error from the typed client is a `BrickServerError`: the server
 * answered with a 5xx that is not one of the contract's declared errors, and the
 * error carries its `status`, `url`, and `body`.
 */
export function isBrickServerError(err: unknown): err is BrickServerError {
  return err instanceof BrickServerError;
}

/** The input type of a generated contract action. */
export type InferActionInput<A> =
  A extends BrickClientAction<infer I, any, any> ? I : unknown;

/** The output type of a generated contract action. */
export type InferActionOutput<A> =
  A extends BrickClientAction<any, infer O, any> ? O : unknown;

/** Union of the error `code`s a generated contract action declares. */
export type InferActionErrorCodes<A> =
  A extends BrickClientAction<any, any, infer E>
    ? Extract<keyof E, string>
    : never;

/**
 * The declared failure shape of an action for `catch` narrowing:
 * ```ts
 * try { await api.page.create(input); }
 * catch (err) {
 *   if (err instanceof ActionExecutionError) {
 *     const code: InferActionErrorCodes<typeof createPage> | "UNAUTHORIZED" | ... = err.code;
 *   }
 * }
 * ```
 * (Standard framework codes are always possible alongside declared ones.)
 */
export type InferActionFailure<A> = ActionExecutionError & {
  code: InferActionErrorCodes<A> | StandardErrorCode | "VALIDATION_FAILED";
};

/**
 * Typed caller for one action. Required inputs stay required. An action can be
 * called bare when its input may be `undefined` (no schema), or is an object
 * whose fields are all optional, which the server reads as `{}`.
 */
export type BrickActionCaller<A> =
  undefined extends InferActionInput<A>
    ? OptionalInputCaller<A>
    : {} extends InferActionInput<A>
      ? OptionalInputCaller<A>
      : (
          input: InferActionInput<A>,
          options?: BrickCallOptions,
        ) => Promise<InferActionOutput<A>>;

type OptionalInputCaller<A> = (
  input?: InferActionInput<A>,
  options?: BrickCallOptions,
) => Promise<InferActionOutput<A>>;

/** Recursively maps action leaves and their namespaces to browser callers. */
export type BrickClient<T> =
  T extends BrickClientSocket<infer I, infer O, infer E>
    ? {
        connect(
          options?: BrickSocketConnectOptions,
        ): BrickSocketClient<I, O, E>;
      }
    : T extends BrickClientAction<any, any, any>
      ? BrickActionCaller<T>
      : T extends object
        ? { [K in keyof T]: BrickClient<T[K]> }
        : T;

interface ResolvedClientOptions {
  baseUrl: string;
  prefix: string;
  headers?: BrickClientOptions["headers"];
  fetch: NonNullable<BrickClientOptions["fetch"]>;
  signal?: AbortSignal;
  timeoutMs?: number;
  connect: typeof connectSocket;
  /** Sees each answer. What it throws is the call's error as it is. */
  answered?: (response: Response) => void;
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (!trimmed)
    throw new Error("[Brick-TS client] `baseUrl` must not be empty.");
  return trimmed;
}

function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) return DEFAULT_PREFIX;
  const withLeading = prefix.startsWith("/") ? prefix : `/${prefix}`;
  return withLeading.length > 1 ? withLeading.replace(/\/+$/, "") : withLeading;
}

function appendFields(target: URLSearchParams | FormData, input: object) {
  for (const [key, value] of Object.entries(input)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === undefined || item === null) continue;
      if (item instanceof Blob) (target as FormData).append(key, item);
      else
        target.append(
          key,
          typeof item === "object" ? JSON.stringify(item) : String(item),
        );
    }
  }
}

function toQueryString(input: unknown): string {
  if (input == null || typeof input !== "object") return "";
  const params = new URLSearchParams();
  appendFields(params, input);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function formDataIfFiles(body: unknown): FormData | undefined {
  if (body == null || typeof body !== "object") return undefined;
  const isFile = (value: unknown) =>
    value instanceof Blob ||
    (Array.isArray(value) && value.some((item) => item instanceof Blob));
  if (!Object.values(body).some(isFile)) return undefined;
  const form = new FormData();
  appendFields(form, body);
  return form;
}

interface PlannedRequest {
  method: string;
  url: string;
  body: unknown;
  hasBody: boolean;
}

function isClientAction(value: unknown): value is BrickClientAction {
  return (
    !!value &&
    typeof value === "object" &&
    (value as BrickClientAction).kind === "action"
  );
}

/** `before` and `value` as one segment of a path, which cannot be empty. A URL drops `.` and `..`, escaped too, and cannot hold half of a surrogate pair. */
function pathSegment(what: string, value: string, before = ""): string {
  if (/^\.{0,2}$|\p{Cs}/u.test(before + value))
    throw new Error(
      `[Brick-TS client] ${what} cannot be ${JSON.stringify(value)} in a URL.`,
    );
  return before + encodeURIComponent(value);
}

/** Drops the header `name` in every letter case. */
function dropHeader(headers: Record<string, string>, name: string) {
  for (const key of Object.keys(headers))
    if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
}

function planRequest(
  path: string[],
  /** Runtime contract value at `path`, when the `contract` option is set. */
  target: unknown,
  input: unknown,
  baseUrl: string,
  prefix: string,
): PlannedRequest {
  if (path.length === 0) {
    throw new Error(
      "[Brick-TS client] No action selected: call a leaf such as `api.page.list(input)`.",
    );
  }
  if (path.length < 2) {
    throw new Error(
      `[Brick-TS client] Cannot address '${path.join(".")}': custom actions need a service segment, e.g. \`api.${path[0]}.<action>(input)\`.`,
    );
  }
  const config = isClientAction(target) ? target.config : undefined;
  const method = config?.method ?? "POST";
  const configuredPath = config?.path;
  const [service, ...action] = path.map(kebabCase);
  let actionPath =
    configuredPath ??
    `${prefix}/${pathSegment("A name", service!)}/${pathSegment("A name", action.join("."))}`;
  let remaining = input;
  if (configuredPath !== undefined) {
    if (!configuredPath.startsWith("/")) {
      throw new Error("[Brick-TS client] Action paths must start with '/'.");
    }
    const source = (input ?? {}) as Record<string, unknown>;
    const record = { ...source };
    actionPath = actionPath.replace(
      /([^/:]*):([^/]+)/g,
      (_match, before: string, key: string) => {
        const value = String(
          (Object.hasOwn(source, key) ? source[key] : undefined) ?? "",
        );
        if (value === "") {
          throw new Error(`[Brick-TS client] Missing path parameter '${key}'.`);
        }
        delete record[key];
        return pathSegment(`Path parameter '${key}'`, value, before);
      },
    );
    remaining = input === undefined ? undefined : record;
  }
  const queryOnly = inputSource(method) === "query";
  return {
    method,
    url: `${baseUrl}${actionPath}${queryOnly ? toQueryString(remaining) : ""}`,
    body: queryOnly ? undefined : remaining,
    hasBody: !queryOnly && remaining !== undefined,
  };
}

function toActionError(status: number, body: unknown, url: string): Error {
  const decoded = decodeError(body, status);
  if (decoded) return decoded;
  if (status >= 500) {
    return new BrickServerError(
      `Unexpected server error (status ${status}) for ${url}.`,
      {
        status,
        url,
        body,
      },
    );
  }
  return new BrickTransportError(
    `Request failed with status ${status} for ${url}.`,
    {
      status,
      url,
      body,
    },
  );
}

async function dispatch(
  resolved: ResolvedClientOptions,
  path: string[],
  target: unknown,
  input: unknown,
  callOptions: BrickCallOptions | undefined,
): Promise<unknown> {
  const { method, url, body, hasBody } = planRequest(
    path,
    target,
    input,
    resolved.baseUrl,
    resolved.prefix,
  );

  const staticHeaders =
    typeof resolved.headers === "function"
      ? await resolved.headers()
      : (resolved.headers ?? {});
  const headers: Record<string, string> = {
    accept: "application/json",
  };
  // A later one replaces an earlier one, as header names have no letter case.
  for (const source of [staticHeaders, callOptions?.headers])
    for (const [name, value] of Object.entries(source ?? {})) {
      dropHeader(headers, name);
      headers[name] = value;
    }
  let payload: string | FormData | undefined;
  if (hasBody) {
    dropHeader(headers, "content-type");
    // `fetch` sets the multipart content-type, with its boundary, itself.
    payload = formDataIfFiles(body);
    if (!payload) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body ?? null);
    }
  }

  const timeoutMs = callOptions?.timeoutMs ?? resolved.timeoutMs;
  let timeoutSignal: AbortSignal | undefined;
  if (timeoutMs !== undefined) timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signals = [
    callOptions?.signal ?? resolved.signal,
    timeoutSignal,
  ].filter((value): value is AbortSignal => value !== undefined);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

  // Called detached: a browser's `fetch` throws "Illegal invocation" when `this` is not the window.
  const send = resolved.fetch;
  let response: Response;
  try {
    response = await send(url, {
      method,
      headers,
      body: payload,
      signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err;
    throw new BrickTransportError(
      `Network request failed for ${url}: ${err instanceof Error ? err.message : String(err)}`,
      { url, cause: err },
    );
  }

  resolved.answered?.(response);

  let parsed: unknown;
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/plain")) {
    parsed = text;
  } else if (text) {
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      if (!response.headers.has("content-type")) {
        parsed = text;
      } else {
        throw new BrickTransportError(`Unparsable response body for ${url}.`, {
          status: response.status,
          url,
          cause: err,
        });
      }
    }
  }

  if (response.ok) return parsed;
  throw toActionError(response.status, parsed, url);
}

function createNamespace(
  resolved: ResolvedClientOptions,
  path: string[],
  node: any,
): any {
  const callable = async (input?: unknown, options?: BrickCallOptions) =>
    dispatch(resolved, path, node, input, options);
  return new Proxy(callable, {
    get(target, prop, receiver) {
      if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
      // Never masquerade as a thenable: awaiting a namespace must not dispatch.
      if (prop === "then" || prop === "catch" || prop === "finally")
        return undefined;
      if (prop === "connect" && node?.kind === "socket") {
        return (options?: BrickSocketConnectOptions) =>
          resolved.connect(resolved.baseUrl, node, {
            ...options,
            signal: options?.signal ?? resolved.signal,
            timeoutMs: options?.timeoutMs ?? resolved.timeoutMs,
          });
      }
      return createNamespace(resolved, [...path, prop], node?.[prop]);
    },
  });
}

/**
 * Typed HTTP client for a Brick app. The frontend never imports the server:
 * `brick dev` and `brick gen client` write a browser-safe contract
 * (`_brick/contract.ts`) with each action's method, path and types.
 *
 * ```ts
 * import { createBrickClient } from "@brickkit/core/client";
 * import { contract, type AppContract } from "./_brick/contract";
 *
 * const api = createBrickClient<AppContract>({
 *   baseUrl: "http://localhost:4000",
 *   contract,
 * });
 * const pages = await api.page.list({ limit: 10, sort: "-createdAt" });
 * const created = await api.page.create({ title: "Hello", content: "World" });
 * ```
 *
 * ## Result / error convention
 *
 * The client uses a throw-based convention that mirrors local `action.execute`
 * semantics, because TypeScript promises cannot encode thrown exception types:
 *
 * - Success → the promise resolves with the action output.
 * - Declared failures (the classes in an action's `errors: [...]`) and framework
 *   guards (UNAUTHORIZED/FORBIDDEN/NOT_FOUND/...) → rejected with
 *   {@link ActionExecutionError} carrying the declared `code`, `status`,
 *   `message`, and `details`. Narrow with `instanceof` and read `err.code`.
 * - Input/output validation failures → rejected with {@link ValidationError},
 *   exactly as local execution throws.
 * - Network failures, unparsable bodies, and non-OK responses outside the
 *   declared contract → {@link BrickTransportError} (4xx) or
 *   {@link BrickServerError} (5xx).
 * - Cancellation via `AbortSignal` → the native `AbortError` propagates
 *   unwrapped so `err.name === "AbortError"` keeps working.
 *
 * ## URL mapping
 *
 * A client path is a namespace walk ending in an action call. Generated
 * browser contracts carry each action's HTTP method and path, including
 * plugin routes, resource routes and consumer overrides. Without
 * runtime metadata, callers use `POST /api/<service>/<action>` with the names
 * in kebab-case (`getSummary` → `get-summary`); resource and plugin routes
 * need the contract.
 * GET/DELETE input is serialized as a query string; other methods send JSON.
 */
export function createBrickClient<TApp extends Record<string, any>>(
  options: BrickClientOptions & { contract: TApp },
): BrickClient<TApp>;
export function createBrickClient<TApp extends Record<string, any>>(
  options: BrickClientOptions,
): BrickClient<TApp>;
export function createBrickClient<TApp extends Record<string, any>>(
  options: BrickClientOptions,
): BrickClient<TApp> {
  if (!options?.baseUrl)
    throw new Error(
      '[Brick-TS client] `baseUrl` is required, e.g. `{ baseUrl: "http://localhost:4000" }`.',
    );
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error(
      "[Brick-TS client] No `fetch` implementation available: pass `fetch` explicitly.",
    );
  }
  const resolved: ResolvedClientOptions = {
    baseUrl: normalizeBaseUrl(options.baseUrl),
    prefix: normalizePrefix(options.prefix),
    headers: options.headers,
    fetch: fetchImpl,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    connect: connectSocket,
  };
  return createNamespace(resolved, [], options.contract);
}

/** What `createRequestClient` takes. */
export interface RequestClientOptions<T extends Record<string, unknown>> {
  /** The app to call: what `Brick.App()` returns, or anything with its `fetch`. */
  readonly app: { readonly fetch: (request: Request) => Promise<Response> };
  /** The request that the page answers. Its user makes the calls, and its abort ends them. */
  readonly request: Request;
  /** The generated contract. */
  readonly contract: T;
  /**
   * The headers of `request` that go on with each call. The list replaces the
   * default: `cookie`, `authorization` and `traceparent`. A header that a call
   * sets itself wins.
   */
  readonly forward?: readonly string[];
  /** Gets each `Set-Cookie` of an answer, errors included, to put on the page's response. */
  readonly onSetCookie?: (value: string) => void;
}

/** Who the user is, and the trace that the page is part of. */
const FORWARDED = ["cookie", "authorization", "traceparent"];

/** `work`, or `reason()` once `signal` aborts: an app may finish a call that nobody waits for. */
async function unlessAborted<A>(
  signal: AbortSignal,
  reason: () => unknown,
  work: () => Promise<A>,
): Promise<A> {
  if (signal.aborted) throw reason();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(reason());
  signal.addEventListener("abort", abort);
  try {
    return await Promise.race([work(), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** The body as text. An abort cancels its source, which `response.text()` would read to the end. */
async function readText(
  { body }: Response,
  signal: AbortSignal,
): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  if (signal.aborted) cancel();
  signal.addEventListener("abort", cancel);
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      // Bun sends a stream of strings too.
      text +=
        typeof value === "string"
          ? value
          : decoder.decode(value, { stream: true });
    }
  } catch (cause) {
    // The cause is the app's own, so its text stays out of the message, as over the network.
    throw new Error("the body of the answer broke off", { cause });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * The typed client for a page that renders in the app's own process. Its calls
 * go to `app.fetch` and not over the network, as the user of `request`.
 *
 * Make one for each request, in the code that answers it. A client that two
 * requests share gives one user the data of another.
 *
 * ```ts
 * const api = createRequestClient({ app, request, contract });
 * const orders = await api.orders.list({});
 * ```
 *
 * It rejects as {@link createBrickClient} does. A call has no client address, so
 * a `rateLimit` with `per: "ip"` does not count it, and sockets do not connect.
 */
export function createRequestClient<T extends Record<string, unknown>>(
  options: RequestClientOptions<T>,
): BrickClient<T> {
  const { app, request, onSetCookie } = options;
  // Read now, as a call may come after the page's answer.
  const left = request.signal;
  const carried = (options.forward ?? FORWARDED).map(
    (name) => [name, request.headers.get(name)] as const,
  );
  const resolved: ResolvedClientOptions = {
    baseUrl: new URL(request.url).origin,
    prefix: DEFAULT_PREFIX,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of carried)
        if (value !== null && !headers.has(name)) headers.set(name, value);
      const signal = init?.signal ? AbortSignal.any([left, init.signal]) : left;
      // A server may give the page's abort a reason of its own, such as the error of the socket.
      const reason = () =>
        left.aborted && signal.reason === left.reason
          ? new DOMException("The page's request was aborted.", "AbortError")
          : signal.reason;
      return unlessAborted(signal, reason, async () => {
        const response = await app.fetch(
          new Request(url, { ...init, headers, signal }),
        );
        // A 204 may have no body, not even an empty one.
        const answer = new Response(
          (await readText(response, signal)) || null,
          response,
        );
        // Node gives a text a type of its own.
        if (!response.headers.has("content-type"))
          answer.headers.delete("content-type");
        return answer;
      });
    },
    answered: (response) => {
      if (onSetCookie)
        for (const cookie of response.headers.getSetCookie())
          onSetCookie(cookie);
    },
    connect: () => {
      throw new Error(
        "[Brick-TS client] A client of `createRequestClient` opens no sockets: the page is sent once. Connect in the browser, with `createBrickClient`.",
      );
    },
  };
  return createNamespace(resolved, [], options.contract);
}
