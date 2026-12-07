// What `wire.test.ts` does to observe an app, kept in one place so the frozen 0.16 answers in `fixtures/wire/wire.json` and the current ones are read the same way.
import { spyOn } from "bun:test";
import { inspect } from "node:util";
import { closed, openSocket, waitFor } from "./socket-helpers";

type Handles = { handle(request: Request): Promise<Response> | Response };
type Fetches = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;
type Listens = {
  listen(port: number): unknown;
  server?: { port?: number | undefined } | null | undefined;
};

// HTTP surface

export const APP = "https://app.example.com";
export const EVIL = "https://evil.example.com";

export const httpOptions = {
  requestLogging: false,
  title: "Wire API",
  cors: { origin: [APP], credentials: true },
  reference: true,
  openApiPath: "/spec.json",
  docsPath: "/api-docs",
  swaggerPath: "/ui",
} as const;

/** What the caller sees: status, type, the CORS headers and the body, without what differs per request. */
export const seenHttp = async (response: Response) => {
  const text = await response.text();
  const type = response.headers.get("content-type") ?? "";
  return {
    status: response.status,
    type: type.split(";")[0],
    cors: [
      "access-control-allow-origin",
      "access-control-allow-credentials",
      "access-control-allow-methods",
      "access-control-allow-headers",
      "access-control-expose-headers",
      "vary",
    ].map((name) => response.headers.get(name)),
    body: type.includes("json")
      ? JSON.parse(text, (key, value) =>
          // Messages are each library's own, and one may name a field twice; the code, status and paths are the contract.
          key === "requestId" || key === "message"
            ? undefined
            : key === "errors"
              ? [
                  ...new Set(
                    value.map((issue: { path: string }) => issue.path),
                  ),
                ].sort()
              : value,
        )
      : text,
  };
};

// Raw sockets

export const socketOptions = { requestLogging: false, drainTimeoutMs: 400 };

const upgrade = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, {
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      ...headers,
    },
  });
const next = (ws: WebSocket) =>
  new Promise<unknown>((resolve) =>
    ws.addEventListener("message", ({ data }) => resolve(data), {
      once: true,
    }),
  );

/** Everything a client observes of the routes, in order. */
export async function observeRawSockets(
  app: Listens & {
    stop(force?: boolean): unknown;
    rawSockets(): { draining: boolean };
  },
) {
  app.listen(0);
  const url = `http://localhost:${app.server!.port}/api/calls`;
  const seen: Record<string, unknown> = {};
  try {
    const ok = { "x-token": "ok" };
    seen.noToken = (await upgrade(`${url}/feed`)).status;
    seen.browser = (
      await upgrade(`${url}/feed`, { ...ok, origin: "https://app.example" })
    ).status;
    const feed = await openSocket(`${url}/feed`, ok);
    seen.protocol = feed.protocol;
    const echoes: unknown[] = [];
    for (const frame of ["123", '{ "a" :  1 }', "plain"]) {
      const reply = next(feed);
      feed.send(frame);
      echoes.push(await reply);
    }
    seen.echoes = echoes;
    const over = await upgrade(`${url}/feed`, ok);
    seen.over = [over.status, over.headers.get("retry-after")];

    const typed = await openSocket(`${url}/typed`);
    const reply = next(typed);
    typed.send('{"n":7}');
    seen.typed = await reply;
    const invalid = await openSocket(`${url}/typed`);
    const invalidCode = closed(invalid);
    invalid.send('{"n":"x"}');
    seen.invalid = await invalidCode;
    const binary = await openSocket(`${url}/typed`);
    const binaryCode = closed(binary);
    binary.send(new Uint8Array([1]));
    seen.binary = await binaryCode;
    const small = await openSocket(`${url}/small`);
    const smallCode = closed(small);
    small.send("x".repeat(11));
    seen.tooLarge = await smallCode;

    const slow = await openSocket(`${url}/gated`);
    seen.noAuth = await closed(slow);
    const wrong = await openSocket(`${url}/gated`);
    const wrongCode = closed(wrong);
    wrong.send("nope");
    seen.badAuth = await wrongCode;
    const gated = await openSocket(`${url}/gated`);
    const gatedReply = next(gated);
    gated.send("ok");
    gated.send("hello");
    seen.authed = await gatedReply;

    // Draining: new upgrades 503, HTTP and the open socket go on, the deadline closes with 1001.
    const goingAway = closed(feed);
    const stopping = app.stop();
    await waitFor(() => app.rawSockets().draining);
    // /feed is at its cap and would answer 503 anyway; /typed has none.
    const refused = await upgrade(`${url}/typed`);
    seen.draining = [refused.status, refused.headers.get("retry-after")];
    seen.health = (await fetch(`${url}/../../_health`)).status;
    const stillEchoing = next(feed);
    feed.send("late");
    seen.stillEchoing = await stillEchoing;
    seen.goingAway = await goingAway;
    await stopping;
  } finally {
    await app.stop(true);
  }
  return seen;
}

/** What of the raw routes a client generated from the app would see: nothing. */
export async function generatedFrom(
  app: Handles & {
    definition: { sockets: unknown };
    rawSockets(): { routes: readonly { path: string }[] };
    stop(force?: boolean): unknown;
  },
) {
  const leaks: boolean[] = [];
  for (const path of ["/_brick/services", "/openapi.json"])
    leaks.push(
      (
        await (await app.handle(new Request(`http://localhost${path}`))).text()
      ).includes("/api/calls/feed"),
    );
  await app.stop(true);
  return {
    sockets: app.definition.sockets,
    leaks,
    routes: app.rawSockets().routes.map(({ path }) => path),
  };
}

// Errors an action throws

/** An error a library throws with a `status`: core does not know it, and answers 500. */
const library = (status: number) =>
  Object.assign(new Error("library secret"), {
    status,
    code: "LIB_CODE",
    details: { secret: 1 },
  });

/** The values an action throws, built with the error classes of whichever version runs them. */
export const errorKinds = (classes: {
  ActionExecutionError: new (
    code: string,
    message: string,
    status?: number,
    details?: unknown,
    options?: ErrorOptions,
  ) => Error;
  ValidationError: new (
    message: string,
    errors?: { path: string; message: string; type?: number }[],
    status?: number,
  ) => Error;
}): Record<string, () => unknown> => {
  const { ActionExecutionError, ValidationError } = classes;
  return {
    "not-found": () =>
      new ActionExecutionError("NOT_FOUND", "No such row", 404),
    conflict: () =>
      new ActionExecutionError("CLASH", "Clash", 409, { id: "a", n: [1, 2] }),
    "no-details": () => new ActionExecutionError("FORBIDDEN", "Nope", 403),
    upstream: () =>
      new ActionExecutionError("UPSTREAM", "Bad gateway: x", 502, { a: 1 }),
    subclass: () =>
      new (class Locked extends ActionExecutionError {})(
        "LOCKED",
        "Locked",
        423,
      ),
    // Core answers the error's own `name`.
    "renamed-4xx": () =>
      Object.assign(new ActionExecutionError("TEAPOT", "Short", 418), {
        name: "TeapotError",
      }),
    "renamed-internal": () =>
      Object.assign(
        new ActionExecutionError("INTERNAL_SERVER_ERROR", "boom", 500),
        { name: "InternalServerError" },
      ),
    "renamed-validation": () =>
      Object.assign(
        new ValidationError("Bad output", [{ path: "/a", message: "x" }], 500),
        { name: "OutputError" },
      ),
    validation: () =>
      new ValidationError("Bad input", [
        { path: "/a", message: "required", type: 45 },
        { path: "/b", message: "too long" },
      ]),
    "validation-500": () =>
      new ValidationError("Bad output", [{ path: "/a", message: "x" }], 500),
    "library-404": () => library(404),
    "library-500": () => library(500),
    "internal-with-cause": () =>
      new ActionExecutionError(
        "INTERNAL_SERVER_ERROR",
        "db failed",
        500,
        undefined,
        { cause: new Error("ROOT CAUSE") },
      ),
    plain: () => new Error("private"),
    string: () => "private",
    lookalike: () => ({
      code: "NOT_FOUND",
      message: "Looks like one",
      status: 404,
    }),
    "code-only": () => Object.assign(new Error("x"), { code: "NOT_FOUND" }),
  };
};

export const postAction = (instance: Handles, name: string) =>
  instance.handle(
    new Request(`http://localhost/api/errs/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );

export const seenError = async (response: Response) => {
  const { requestId: _, ...body } = (await response.json()) as any;
  return { status: response.status, body };
};

/** What one request to an action answered and logged on `console.error`: the answer, how many lines, and whether the root cause is in them. */
export async function answeredAndLogged(
  app: Handles,
  name: string,
  log: { mock: { calls: unknown[][] }; mockClear(): void },
) {
  log.mockClear();
  const answered = await seenError(await postAction(app, name));
  const logged = log.mock.calls
    .map((args) => args.map((arg) => inspect(arg)).join(" "))
    .join("\n");
  return {
    answered,
    lines: log.mock.calls.length,
    rootCause: logged.includes("ROOT CAUSE"),
  };
}

// Socket handler failures

export const socketFailureOptions = {
  requestLogging: false,
  docs: false,
  prefix: "/v2",
};

/** What a client sees when a handler fails with a declared 503, and how many lines were logged. */
export const observeSocketFailure = async (app: Listens) => {
  app.listen(0);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const ws = await openSocket(
      `http://localhost:${app.server!.port}/v2/chat/live`,
    );
    const frame = new Promise<any>((resolve) =>
      ws.addEventListener("message", ({ data }) =>
        resolve(JSON.parse(String(data))),
      ),
    );
    ws.send(JSON.stringify({ event: "say", data: "x" }));
    const { data } = await frame;
    await Bun.sleep(50);
    return {
      code: data.code,
      status: data.status,
      logged: log.mock.calls.length,
    };
  } finally {
    log.mockRestore();
  }
};

// A probe action asked one thing

/** What an app answered for one request to a probe action: the status, type, the ids it carried, and the body without its request id. */
export async function probeAnswer(response: Response) {
  const { requestId, ...body } = await response.json();
  return {
    status: response.status,
    type: response.headers.get("content-type")?.split(";")[0],
    traced: [
      response.headers.get("x-trace-id")?.startsWith("tr_"),
      response.headers.get("x-request-id") === requestId,
    ],
    body,
  };
}

/** The probe action `go` asked `input`: as a JSON body, or as a query when it is a GET. */
export async function askProbe(
  fetch: Fetches,
  input: unknown,
  method?: "GET" | null,
) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(
    (method ? input : {}) as Record<string, unknown>,
  ))
    for (const item of [value].flat() as string[]) query.append(key, item);
  return probeAnswer(
    await fetch(
      method ? `/api/probe/go?${query}` : "/api/probe/go",
      method
        ? { method }
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
          },
    ),
  );
}

/** The status and body of the probe action `go` asked `input`, as a JSON body or, for a GET, as a query. */
export async function askStrict(
  fetch: Fetches,
  input: unknown,
  method?: "GET" | null,
) {
  const response = method
    ? await fetch(
        `/api/probe/go?${new URLSearchParams(input as Record<string, string>)}`,
      )
    : await fetch("/api/probe/go", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
  const { requestId: _id, ...body } = await response.json();
  return { status: response.status, body };
}

// A body that is not JSON

export async function askNotJson(fetch: Fetches, path: string) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": "req_mine" },
    body: "{not json",
  });
  return {
    status: response.status,
    type: response.headers.get("content-type")?.split(";")[0],
    ids: [
      response.headers.get("x-trace-id")?.startsWith("tr_"),
      response.headers.get("x-request-id"),
    ],
    body: await response.json(),
  };
}

// How a body is read

export const bodies: [string, string | undefined, string][] = [
  ["a JSON null", "application/json", "null"],
  ["JSON under a mixed-case type", "Application/JSON", '{"a":"x"}'],
  ["bad JSON as text/plain", "text/plain", "{bad"],
  ["good JSON as text/plain", "text/plain", '{"a":"x"}'],
  ["bad JSON with no content type", undefined, "{bad"],
  ["an empty body with no content type", undefined, ""],
  ["a form that is not a form", "application/x-www-form-urlencoded", "%%%"],
  ["a form with the field", "application/x-www-form-urlencoded", "a=x"],
];

/** `over` "http" sends through a real listener, as a client does: there an empty body reaches the handler as no body. */
export async function askBody(
  app: Listens,
  fetch: Fetches,
  path: string,
  type: string | undefined,
  body: string | undefined,
  over: "handle" | "http" = "handle",
) {
  const init: RequestInit = {
    method: "POST",
    headers: type ? { "content-type": type } : {},
    ...(body === undefined ? {} : { body }),
  };
  if (over === "http") app.listen(0);
  const response = await (over === "http"
    ? globalThis.fetch(`http://localhost:${app.server!.port}${path}`, init)
    : fetch(path, init));
  const { requestId: _id, ...rest } = await response
    .json()
    .catch(() => ({ requestId: undefined }));
  return { status: response.status, body: rest };
}

/** What a form body with a list field answers: core's success body also carries its context, which has nothing to compare. */
export async function askForm(fetch: Fetches, body: string) {
  const response = await fetch("/api/probe/many", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const { requestId: _id, ...rest } = await response.json();
  return {
    status: response.status,
    errors: rest.errors,
    input: rest.input ?? rest,
  };
}

// TestApp fetch

const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export const fetchCalls: Array<(fetch: Fetches) => Promise<Response>> = [
  (fetch) => fetch("/api/probe/echo", post({ id: "a" })),
  (fetch) =>
    fetch(new URL("http://localhost/api/probe/echo"), post({ id: "b" })),
  (fetch) =>
    fetch(new Request("http://localhost/api/probe/echo", post({ id: "c" }))),
  // An init overrides the Request's own fields, as in `fetch`.
  (fetch) =>
    fetch(
      new Request("http://localhost/api/probe/echo", post({ id: "x" })),
      post({ id: "d" }),
    ),
  (fetch) => fetch(new Request("http://localhost/api/probe/nope")),
];

export const answerOfFetch = async (response: Response) => [
  response.status,
  (await response.text()).slice(0, 80),
];

// onResponse and onError

export const HOOKS_ORIGIN = "https://app.example.com";

/** Hooks both versions run: a header or two on every response, and every failure reported to `report`. */
export const hookOptions = (
  report: (request: Request, error: any) => void,
) => ({
  requestLogging: false as const,
  cors: { origin: [HOOKS_ORIGIN] },
  onResponse: ({ headers, status }: { headers: Headers; status: number }) => {
    headers.set("x-frame-options", "DENY");
    headers.append("vary", "Cookie");
    if (status >= 500) headers.set("cache-control", "no-store");
  },
  onError: ({ error, request }: { error: unknown; request: Request }) =>
    void report(request, error),
});

export const reportLine = (request: Request, error: any) =>
  `${new URL(request.url).pathname} ${error instanceof Error ? error.message : String(error)}`;

export const hookRequests: [string, string, RequestInit?][] = [
  ["action", "POST /api/hooks/ok"],
  ["invalid", "POST /api/hooks/val", { body: "{}" }],
  ["failed", "POST /api/hooks/boom"],
  ["not found", "GET /nope"],
  ["health", "GET /_health"],
  ["openapi", "GET /openapi.json"],
  ["docs", "GET /docs"],
  [
    "preflight",
    "OPTIONS /api/hooks/ok",
    {
      headers: {
        origin: HOOKS_ORIGIN,
        "access-control-request-method": "POST",
      },
    },
  ],
  ["cors", "POST /api/hooks/ok", { headers: { origin: HOOKS_ORIGIN } }],
];

export const hookRequest = ([, route, init]: (typeof hookRequests)[number]) => {
  const [method, path] = route.split(" ") as [string, string];
  return new Request(`http://localhost${path}`, {
    method,
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
};

/** Every header but the ones that differ per request, and the content type without its charset. */
export const headersOf = (response: Response) =>
  [...response.headers]
    .map(([name, value]) => [
      name,
      name === "content-type" ? value.split(";")[0]! : value,
    ])
    .filter(
      ([name]) =>
        ![
          "x-trace-id",
          "x-request-id",
          "traceparent",
          "content-length",
        ].includes(name!),
    )
    .sort(([a], [b]) => a!.localeCompare(b!));

// An output key set to undefined

export const undefinedPost = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
};

/** What each case's action returns, `undefined` keys included. */
export const undefinedValues: Record<string, unknown> = {
  "an optional field": { name: "a", domain: undefined },
  "an optionalKey field": { domain: undefined },
  "a nested object and an array of objects": {
    a: { b: undefined },
    list: [{ c: undefined }, { c: 1 }],
  },
  "an explicit null": { a: null, b: null },
  "no output schema": { a: undefined, list: [{ b: undefined }] },
};

// A body over its limit

export const LIMIT = 100;
export const SECRET = "whsec-wire-secret";
const hex = (text: string) =>
  new Bun.CryptoHasher("sha256", SECRET).update(text).digest("hex");
/** A JSON payload of exactly `bytes` bytes. */
const payload = (bytes: number) => {
  const wrapper = JSON.stringify({ action: "" }).length;
  return JSON.stringify({ action: "a".repeat(bytes - wrapper) });
};
/** The same bytes, with no Content-Length: a chunked body is counted as it arrives. */
const chunked = (text: string, chunk = 16) => {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + chunk));
      offset += chunk;
    },
  });
};

export const limitRequest = (path: string, size: number, streamed: boolean) => {
  const text = payload(size);
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature": hex(text),
    },
    body: streamed ? chunked(text) : text,
    ...(streamed && { duplex: "half" }),
  } as RequestInit);
};

export async function limitAnswer(response: Response) {
  const {
    requestId: _id,
    traceId: _trace,
    ...rest
  } = await response.json().catch(() => ({}) as Record<string, unknown>);
  return {
    status: response.status,
    ids: [
      response.headers.has("x-trace-id"),
      response.headers.has("x-request-id"),
    ],
    body: rest,
  };
}
