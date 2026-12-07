// Part of the recording script: deleted with it when classic core is.
import {
  ActionExecutionError,
  ValidationError,
  brick as coreBrick,
  createMcpHandler as coreMcpHandler,
  createMcpRegistry as coreMcpRegistry,
  defineService as coreService,
  hmacSignature as coreHmac,
  resetGlobalRegistry,
  t as coreType,
} from "@brickkit/core";
import { createTestApp as coreTestApp } from "@brickkit/core/testing";
import {
  LIMIT,
  SECRET,
  answerOfFetch,
  answeredAndLogged,
  askBody,
  askForm,
  askNotJson,
  askProbe,
  askStrict,
  errorKinds,
  fetchCalls,
  generatedFrom,
  headersOf,
  hookOptions,
  hookRequest,
  hookRequests,
  httpOptions,
  limitAnswer,
  observeRawSockets,
  observeSocketFailure,
  reportLine,
  socketFailureOptions,
  socketOptions,
  undefinedPost,
  undefinedValues,
} from "../../wire-shared";
import { captureResponse } from "./capture";
import { outputCases, validationCases } from "./wire-validation";

/** `console.error`, collected instead of printed, for the length of a scenario. */
function muteErrors() {
  const original = console.error;
  const log = {
    mock: { calls: [] as unknown[][] },
    mockClear: () => void (log.mock.calls.length = 0),
    restore: () => void (console.error = original),
  };
  console.error = (...args: unknown[]) => void log.mock.calls.push(args);
  return log;
}

// HTTP surface

function httpApp() {
  resetGlobalRegistry();
  const files = coreService("files");
  files.action({
    name: "upload",
    input: coreType.Object({
      file: coreType.File({ maxSize: 16 }),
      copies: coreType.Number(),
    }),
    output: coreType.Object({ text: coreType.String() }),
    execute: async ({ input }: any) => ({
      text: `${input.file.name}:${await input.file.text()}x${input.copies}`,
    }),
  });
  return coreBrick({
    ...httpOptions,
    services: [files],
    endpoints: [
      {
        method: "GET",
        path: "/p/:slug",
        handler: ({ params, set }: any) => {
          set.headers["content-type"] = "text/html; charset=utf-8";
          set.status = params.slug === "hello" ? 200 : 404;
          return `<h1>${params.slug}</h1>`;
        },
      },
    ],
  });
}

// Denied calls

function deniedApp() {
  resetGlobalRegistry();
  const orders = coreService("orders", {
    context: ({ request }: any) => {
      const id = request.headers.get("authorization");
      return {
        user: id
          ? { id, role: request.headers.get("x-role") ?? "member" }
          : null,
      };
    },
  });
  orders.action({
    name: "secret",
    authorize: ({ ctx }: any) => ctx.user !== null,
    execute: () => "classified",
  });
  orders.action({
    name: "admin",
    authorize: ({ ctx }: any) => ctx.user?.role === "admin",
    execute: () => "done",
  });
  return coreBrick({ services: [orders], requestLogging: false });
}

// Raw sockets

function rawSocketApp() {
  resetGlobalRegistry();
  const classic = coreService("calls", {
    context: ({ request }: any) => ({
      token: request?.headers.get("x-token") ?? "",
    }),
  });
  classic.rawSocket({
    name: "feed",
    maxConnections: 1,
    authorize: ({ ctx }: any) => ctx.token === "ok",
    message: ({ data, socket }: any) => void socket.send(`echo ${data}`),
  });
  classic.rawSocket({
    name: "typed",
    schema: coreType.Object({ n: coreType.Number() }),
    message: ({ data, socket }: any) => void socket.send(`n ${data.n}`),
  });
  classic.rawSocket({
    name: "small",
    maxPayloadBytes: 10,
    message() {},
  });
  classic.rawSocket({
    name: "gated",
    preAuth: {
      timeoutMs: 150,
      message: ({ data, socket }: any) =>
        void (data === "ok" ? socket.authenticate() : socket.close(1008)),
    },
    message: ({ data, socket }: any) => void socket.send(`in ${data}`),
  });
  return coreBrick({ ...socketOptions, services: [classic] });
}

// Errors an action throws

const kinds = errorKinds({ ActionExecutionError, ValidationError });

let errsApp: ReturnType<typeof coreBrick> | undefined;
function errs() {
  if (errsApp) return errsApp;
  resetGlobalRegistry();
  const classic = coreService("errs");
  for (const [kind, make] of Object.entries(kinds)) {
    classic.action({
      name: `${kind}-throw`,
      execute: () => {
        throw make();
      },
    });
    classic.action({
      name: `${kind}-reject`,
      execute: async () => {
        throw make();
      },
    });
  }
  return (errsApp = coreBrick({ services: [classic], requestLogging: false }));
}

// A probe action

/** One service `probe` on a test app, with the actions `define` adds. */
async function probe<T>(
  define: (service: any) => void,
  run: (app: ReturnType<typeof coreTestApp>) => Promise<T>,
  options: Parameters<typeof coreTestApp>[0] = {},
) {
  resetGlobalRegistry();
  const service = coreService("probe");
  define(service);
  const app = coreTestApp({ ...options, services: [service] });
  try {
    return await run(app);
  } finally {
    await app.cleanup();
  }
}

const closed = { additionalProperties: false };
const nested = coreType.Object({ b: coreType.String() });
/** The classic input schema each shape of `wire.test.ts`'s strict tests asks, by name. */
const strictShapes: Record<string, any> = {
  default: coreType.Object(
    {
      a: coreType.String(),
      n: nested,
      l: coreType.Array(nested),
      o: coreType.Optional(nested),
    },
    closed,
  ),
  union: coreType.Object(
    {
      n: coreType.Union([nested, coreType.Null()]),
      u: coreType.Union([nested, coreType.String()]),
    },
    closed,
  ),
  nullable: coreType.Object(
    { a: coreType.String(), n: coreType.Union([nested, coreType.Null()]) },
    closed,
  ),
  query: coreType.Object({ a: coreType.String() }, closed),
  deep: coreType.Object(
    { n: coreType.Object({ b: coreType.String() }, closed) },
    closed,
  ),
};

const outputSchemas: Record<string, any> = {
  "an optional field": coreType.Object({
    name: coreType.String(),
    domain: coreType.Optional(coreType.String()),
  }),
  "an optionalKey field": coreType.Object({
    domain: coreType.Optional(coreType.String()),
  }),
  "a nested object and an array of objects": coreType.Object({
    a: coreType.Object({ b: coreType.Optional(coreType.String()) }),
    list: coreType.Array(
      coreType.Object({ c: coreType.Optional(coreType.Number()) }),
    ),
  }),
  "an explicit null": coreType.Object({
    a: coreType.Union([coreType.String(), coreType.Null()]),
    b: coreType.Optional(coreType.Union([coreType.String(), coreType.Null()])),
  }),
  "no output schema": undefined,
};

export const scenarios: Record<string, (...args: any[]) => unknown> = {
  "wire/http": async (request: Request) =>
    captureResponse(await httpApp().handle(request), request),

  "wire/denied": async (request: Request) =>
    captureResponse(await deniedApp().handle(request), request),

  "wire/raw-sockets": () => observeRawSockets(rawSocketApp()),

  "wire/raw-sockets-generated": () => generatedFrom(rawSocketApp()),

  /** What classic answered and logged for an action that throws, and for one that rejects. */
  "wire/errors": async (kind: string) => {
    const log = muteErrors();
    try {
      const app = errs();
      return {
        throw: await answeredAndLogged(app, `${kind}-throw`, log),
        reject: await answeredAndLogged(app, `${kind}-reject`, log),
      };
    } finally {
      log.restore();
    }
  },

  "wire/errors-mcp": async (kind: string) => {
    const log = muteErrors();
    try {
      resetGlobalRegistry();
      const classic = coreService("tools");
      classic.tool({
        name: `${kind}-throw`,
        description: kind,
        input: coreType.Object({}),
        execute: () => {
          throw kinds[kind]!();
        },
      });
      const handler = coreMcpHandler({
        registry: coreMcpRegistry({ services: [classic] }),
        serverInfo: { name: "t", version: "1" },
      });
      return await (
        await handler(
          new Request("http://localhost/mcp", {
            method: "POST",
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: `${kind}-throw`, arguments: {} },
            }),
          }),
        )
      ).json();
    } finally {
      log.restore();
    }
  },

  "wire/socket-failure": async () => {
    resetGlobalRegistry();
    const classic = coreService("chat");
    classic.socket({
      name: "live",
      input: { say: coreType.String() },
      output: { message: coreType.String() },
      allowMissingOrigin: true,
      errors: { DOWN: { message: "Down", status: 503 } },
      handlers: {
        say: () => {
          throw new ActionExecutionError("DOWN", "Down", 503);
        },
      },
    });
    const app = coreBrick({ ...socketFailureOptions, services: [classic] });
    return observeSocketFailure(app).finally(() => app.stop(true));
  },

  "wire/validation": (name: string, input: unknown, method?: "GET" | null) =>
    probe(
      (service) =>
        void service.action({
          name: "go",
          method: method ?? undefined,
          input:
            name === "format"
              ? coreType.Object({ a: coreType.String({ format: "uuid" }) })
              : validationCases.find((item) => item.name === name)!.core,
          execute: () => "ok",
        }),
      ({ fetch }) => askProbe(fetch, input, method),
    ),

  /** Core hides an output failure's errors over HTTP, so they show on the error the action throws. */
  "wire/validation-output": async (name: string, value: unknown) => {
    resetGlobalRegistry();
    const classic = coreService("probe");
    const go = classic.action({
      name: "go",
      output: outputCases[name],
      execute: () => value as any,
    });
    const failure = await (go as any)().then(
      () => undefined,
      (error: any) => error,
    );
    return {
      status: failure.status,
      errors: failure.errors.map(({ path, message }: any) => ({
        path,
        message,
      })),
    };
  },

  "wire/strict": (shape: string, input: unknown, method?: "GET" | null) =>
    probe(
      (service) =>
        void service.action({
          name: "go",
          method: method ?? undefined,
          input: strictShapes[shape],
          execute: ({ input }: any) => input,
        }),
      ({ fetch }) => askStrict(fetch, input, method),
    ),

  "wire/not-json": (path: string) =>
    probe(
      (service) =>
        void service.action({
          name: "go",
          input: coreType.Object({ a: coreType.String() }),
          execute: () => "ok",
        }),
      ({ fetch }) => askNotJson(fetch, path),
      {
        endpoints: [{ method: "POST", path: "/raw", handler: () => "ok" }],
      },
    ),

  "wire/body": (
    path: string,
    type: string | undefined,
    body: string | undefined,
    over: "handle" | "http" = "handle",
  ) =>
    probe(
      (service) => {
        service.action({
          name: "go",
          input: coreType.Object({ a: coreType.String() }),
          execute: () => "ok",
        });
        service.action({
          name: "opt",
          input: coreType.Object({ a: coreType.Optional(coreType.String()) }),
          execute: () => "ok",
        });
        service.action({ name: "noin", execute: () => "ok" });
        service.action({
          name: "any",
          input: coreType.Unknown(),
          execute: () => "ok",
        });
      },
      ({ app, fetch }) => askBody(app, fetch, path, type, body, over),
      { endpoints: [{ method: "POST", path: "/raw", handler: () => "ok" }] },
    ),

  "wire/body-form": (body: string) =>
    probe(
      (service) =>
        void service.action({
          name: "many",
          input: coreType.Object({ a: coreType.Array(coreType.String()) }),
          execute: (input: any) => input,
        }),
      ({ fetch }) => askForm(fetch, body),
    ),

  "wire/test-fetch": () =>
    probe(
      (service) =>
        void service.action({
          name: "echo",
          input: coreType.Object({ id: coreType.String() }),
          output: coreType.Object({ id: coreType.String() }),
          execute: ({ input }: any) => ({ id: input.id }),
        }),
      async ({ fetch }) => {
        const answers = [];
        for (const call of fetchCalls)
          answers.push(await answerOfFetch(await call(fetch)));
        return answers;
      },
    ),

  /** What each kind of response carried, with both hooks set, and what the error hook was told. */
  "wire/hooks": async () => {
    const log = muteErrors();
    try {
      resetGlobalRegistry();
      const reported: string[] = [];
      const service = coreService("hooks");
      service.action({ name: "ok", execute: () => ({ ok: true }) });
      service.action({
        name: "boom",
        execute: () => {
          throw new Error("secret");
        },
      });
      service.action({
        name: "val",
        input: coreType.Object({ a: coreType.String() }),
        execute: () => ({}),
      });
      const app = coreBrick({
        ...hookOptions((request, error) =>
          reported.push(reportLine(request, error)),
        ),
        services: [service],
      });
      const responses: Record<string, unknown> = {};
      for (const item of hookRequests) {
        const response = await app.handle(hookRequest(item));
        responses[item[0]] = {
          headers: headersOf(response),
          status: response.status,
        };
      }
      return { responses, reported };
    } finally {
      log.restore();
    }
  },

  "wire/undefined": (name: string) =>
    probe(
      (service) =>
        void service.action({
          name: "go",
          output: outputSchemas[name],
          execute: () => undefinedValues[name],
        }),
      async ({ fetch }) => {
        const response = await fetch("/api/probe/go", undefinedPost);
        return [response.status, await response.text()];
      },
    ),

  "wire/body-limit": async (request: Request) => {
    resetGlobalRegistry();
    const hooks = coreService("hooks");
    hooks.webhook({
      name: "signed",
      verify: coreHmac({ secret: SECRET, header: "x-signature" }),
      input: coreType.Object({ action: coreType.String() }),
      maxBodyBytes: LIMIT,
      replay: false,
      execute: () => {},
    } as never);
    const app = coreTestApp({
      services: [hooks],
      endpoints: [
        {
          method: "POST",
          path: "/raw",
          maxBodyBytes: LIMIT,
          handler: ({ body }: any) => ({ got: JSON.stringify(body).length }),
        },
      ],
    });
    try {
      return await limitAnswer(await app.app.handle(request));
    } finally {
      await app.cleanup();
    }
  },
};
