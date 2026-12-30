import { expect, it, onTestFinished, spyOn } from "bun:test";
import { format } from "node:util";
import {
  Chunk,
  Effect,
  HashMap,
  Option,
  Layer,
  Logger,
  Redacted,
  References,
  Schema,
  SchemaTransformation,
  Tracer,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Brick from "../src";
import { rawSocket, socket as declareSocket } from "../../sockets/src";
import { postJson, track } from "./helpers";
import { recordSpans } from "./record-spans";

const TOKEN = "tok_live_4f9a8b7c6d5e";

const Credential = Schema.Struct({
  id: Schema.String,
  accessToken: Schema.optionalKey(Brick.Sensitive(Schema.String)),
});

const serve = (service: Brick.AnyService) =>
  track(Brick.App({ services: [service], requestLogging: false, docs: false }));

function credentials(reveal?: Brick.Reveal<{ readonly id: string }>) {
  const service = Brick.Service("integrations");
  const action = service.action({
    name: "getCredential",
    input: Schema.Struct({ id: Schema.String }),
    output: Credential,
    reveal,
    execute: ({ input }) =>
      Effect.succeed({ id: input.id, accessToken: TOKEN }),
  });
  const app = serve(service);
  return { action, app };
}

const lines = async (run: () => Promise<unknown>) => {
  const out: string[] = [];
  const spies = (["log", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation((...args: unknown[]) => {
      out.push(format(...args));
    }),
  );
  try {
    await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return out.join("\n");
};

it("strips a sensitive output field by default, over HTTP and in-process", async () => {
  const { action, app } = credentials();
  const response = await postJson(app, "/api/integrations/get-credential", {
    id: "c1",
  });
  expect(await response.json()).toEqual({ id: "c1" });
  expect(await Effect.runPromise(action.run({ id: "c1" }))).toEqual({
    id: "c1",
  });
});

it("keeps a required sensitive field when reveal is true", async () => {
  const service = Brick.Service("keys");
  const action = service.action({
    name: "createApiKey",
    output: Schema.Struct({
      id: Schema.String,
      secret: Brick.Sensitive(Schema.String),
    }),
    reveal: true,
    execute: () => Effect.succeed({ id: "k1", secret: TOKEN }),
  });
  const app = serve(service);
  const response = await postJson(app, "/api/keys/create-api-key");
  expect(await response.json()).toEqual({ id: "k1", secret: TOKEN });
  expect(await Effect.runPromise(action.run())).toEqual({
    id: "k1",
    secret: TOKEN,
  });
});

it("asks reveal per field and call: one caller gets the field, another does not", async () => {
  const service = Brick.Service("integrations");
  const action = service.action({
    name: "getCredential",
    input: Schema.Struct({ id: Schema.String }),
    output: Credential,
    reveal: ({ field, ctx }) =>
      Effect.succeed(field === "/accessToken" && ctx.caller === "mailer"),
    execute: ({ input }) =>
      Effect.succeed({ id: input.id, accessToken: TOKEN }),
  });
  const call = (caller: string) =>
    Effect.runPromise(action.run({ id: "c1" }, { caller }));
  expect(await call("mailer")).toEqual({ id: "c1", accessToken: TOKEN });
  expect(await call("billing")).toEqual({ id: "c1" });
});

it("follows nested objects and arrays, naming each field by its JSON pointer", async () => {
  const fields: string[] = [];
  const rows = [
    { id: "a", token: "token-a-123456" },
    { id: "b", token: "token-b-123456" },
  ];
  const service = Brick.Service("tokens");
  const action = service.action({
    name: "listTokens",
    output: Schema.Struct({
      items: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          token: Schema.optionalKey(Brick.Sensitive(Schema.String)),
        }),
      ),
      owner: Schema.Struct({
        name: Schema.String,
        key: Schema.optionalKey(Brick.Sensitive(Schema.String)),
      }),
    }),
    reveal: ({ field }) => {
      fields.push(field);
      return Effect.succeed(field === "/items/1/token");
    },
    execute: () =>
      Effect.succeed({
        items: rows,
        owner: { name: "o", key: "owner-key-123456" },
      }),
  });
  expect(await Effect.runPromise(action.run())).toEqual({
    items: [{ id: "a" }, { id: "b", token: "token-b-123456" }],
    owner: { name: "o" },
  });
  expect(fields.sort()).toEqual([
    "/items/0/token",
    "/items/1/token",
    "/owner/key",
  ]);
  expect(rows[0]!.token).toBe("token-a-123456");
});

it("removes the field when reveal answers anything but true, or fails", async () => {
  for (const verdict of [
    Effect.succeed(false),
    Effect.fail("no"),
    Effect.die(new Error("boom")),
  ]) {
    const { action } = credentials(() => verdict as Effect.Effect<boolean>);
    expect(await Effect.runPromise(action.run({ id: "c1" }))).toEqual({
      id: "c1",
    });
  }
});

it("removes sensitive record values and union branch fields", async () => {
  const service = Brick.Service("shapes");
  const action = service.action({
    name: "all",
    output: Schema.Struct({
      env: Schema.Record(Schema.String, Brick.Sensitive(Schema.String)),
      either: Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("a"),
          secret: Schema.optionalKey(Brick.Sensitive(Schema.String)),
        }),
        Schema.Struct({ kind: Schema.Literal("b") }),
      ]),
    }),
    execute: () =>
      Effect.succeed({
        env: { A: "value-a-123456", B: "value-b-123456" },
        either: { kind: "a" as const, secret: "union-secret-123" },
      }),
  });
  expect(await Effect.runPromise(action.run())).toEqual({
    env: {},
    either: { kind: "a" },
  });
});

it("refuses at startup a required sensitive output field without reveal: true", () => {
  for (const reveal of [undefined, false, () => Effect.succeed(true)])
    expect(() =>
      Brick.Service("leaky").action({
        name: "leaky",
        output: Schema.Struct({
          items: Schema.Array(
            Schema.Struct({ token: Brick.Sensitive(Schema.String) }),
          ),
        }),
        reveal,
        execute: () => Effect.succeed({ items: [] }),
      }),
    ).toThrow(
      "Service 'leaky' action 'leaky': sensitive output field '/items/*/token' is removed unless `reveal` allows it, so the schema must let it be absent",
    );
});

it("refuses at startup an output whose stripping would remove a public field", () => {
  expect(() =>
    Brick.Service("shadow").action({
      name: "shadow",
      output: Schema.Union([
        Schema.Struct({
          value: Schema.optionalKey(Brick.Sensitive(Schema.String)),
        }),
        Schema.Struct({ value: Schema.String }),
      ]),
      execute: () => Effect.succeed({ value: "n" }),
    }),
  ).toThrow("also matches the unmarked field '/value'");
});

it("refuses at startup a mark inside a recursive schema", () => {
  interface Node {
    readonly secret: string;
    readonly next?: Node;
  }
  const Node: Schema.Codec<Node> = Schema.Struct({
    secret: Brick.Sensitive(Schema.String),
    next: Schema.optionalKey(Schema.suspend((): Schema.Codec<Node> => Node)),
  });
  expect(() =>
    Brick.Service("loop").action({
      name: "loop",
      input: Schema.Struct({ node: Schema.suspend(() => Node) }),
      execute: () => Effect.succeed(1),
    }),
  ).toThrow("which sensitive fields do not follow");
});

it("keeps a sensitive input value out of logs and the error response", async () => {
  const service = Brick.Service("auth");
  service.action({
    name: "connect",
    input: Schema.Struct({
      user: Schema.String,
      password: Brick.Sensitive(Schema.String),
    }),
    execute: ({ input }) =>
      Effect.gen(function* () {
        yield* Effect.log(input);
        yield* Effect.logWarning(`connecting with ${input.password}`);
        return yield* Effect.die(
          new Error(`login failed for ${input.password}`),
        );
      }),
  });
  const app = serve(service);
  let response!: Response;
  const output = await lines(async () => {
    response = await postJson(app, "/api/auth/connect", {
      user: "ada",
      password: TOKEN,
    });
  });
  expect(response.status).toBe(500);
  expect(output).toContain("password: '[REDACTED]'");
  expect(output).toContain("ada");
  expect(output).not.toContain(TOKEN);
  expect(JSON.stringify(await response.json())).not.toContain(TOKEN);
});

class Bad extends Schema.TaggedError<Bad>()(
  "Bad",
  { message: Schema.String, details: Schema.optional(Schema.Unknown) },
  { httpApiStatus: 400 },
) {}

it("redacts a secret registered with redact() before execute logs it or fails with it", async () => {
  const service = Brick.Service("secrets");
  service.action({
    name: "load",
    input: Schema.Struct({ password: Brick.Sensitive(Schema.String) }),
    errors: [Bad],
    execute: () =>
      Effect.gen(function* () {
        const key = "loaded-secret-key-9876";
        yield* Brick.redact(key);
        yield* Effect.log(`using ${key}`);
        return yield* new Bad({
          message: `rejected ${key}`,
          details: { key, nested: [key] },
        });
      }),
  });
  const app = serve(service);
  let response!: Response;
  const output = await lines(async () => {
    response = await postJson(app, "/api/secrets/load", { password: TOKEN });
  });
  expect(response.status).toBe(400);
  expect(output).not.toContain("loaded-secret-key-9876");
  expect(output).toContain("using [REDACTED]");
  const body = await response.json();
  expect(JSON.stringify(body)).not.toContain("loaded-secret-key-9876");
  expect(body.message).toBe("rejected [REDACTED]");
  expect(body.details).toEqual({ key: "[REDACTED]", nested: ["[REDACTED]"] });
});

class Broke extends Schema.TaggedError<Broke>()(
  "Broke",
  { message: Schema.String },
  { httpApiStatus: 500 },
) {}

it("logs a declared 5xx error with its cause, with the input's secrets redacted from both", async () => {
  const service = Brick.Service("secrets");
  service.action({
    name: "load",
    input: Schema.Struct({ password: Brick.Sensitive(Schema.String) }),
    execute: ({ input }) =>
      Effect.sync(() => {
        throw Object.assign(
          new Broke({ message: `failed for ${input.password}` }),
          {
            cause: new Error(`ROOT CAUSE ${input.password}`),
          },
        );
      }),
  });
  const app = serve(service);
  let response!: Response;
  const output = await lines(async () => {
    response = await postJson(app, "/api/secrets/load", { password: TOKEN });
  });
  expect(response.status).toBe(500);
  expect(JSON.stringify(await response.json())).not.toContain(TOKEN);
  expect(output).toContain("Server action error");
  expect(output).toContain("ROOT CAUSE [REDACTED]");
  expect(output).not.toContain(TOKEN);
});

it("redacts a logged object's secret that has a newline, quotes and backslashes, or is very long", async () => {
  const awkward = 'line1\nli"ne2\\end-' + "x".repeat(300);
  const service = Brick.Service("awkward");
  service.action({
    name: "log",
    input: Schema.Struct({ secret: Brick.Sensitive(Schema.String) }),
    execute: ({ input }) =>
      Effect.gen(function* () {
        yield* Effect.log({ wrapped: input.secret });
        yield* Effect.log(JSON.stringify(input));
        yield* Effect.log(`value=${input.secret}!`);
      }),
  });
  const app = serve(service);
  const output = await lines(() =>
    postJson(app, "/api/awkward/log", { secret: awkward }),
  );
  expect(output).not.toContain("x".repeat(40));
  expect(output).toContain("value=[REDACTED]!");
});

it("leaves booleans and short numbers in logs when redact() takes them", async () => {
  const service = Brick.Service("numbers");
  service.action({
    name: "log",
    input: Schema.Struct({ secret: Brick.Sensitive(Schema.String) }),
    execute: () =>
      Effect.gen(function* () {
        yield* Brick.redact({ flag: true, small: 42, big: 123456789 });
        yield* Effect.log({ flag: true, small: 42, big: 123456789 });
      }),
  });
  const app = serve(service);
  const output = await lines(() =>
    postJson(app, "/api/numbers/log", { secret: TOKEN }),
  );
  expect(output).toContain("flag: true");
  expect(output).toContain("small: 42");
  expect(output).toContain("big: '[REDACTED]'");
});

it("keeps two concurrent requests' sets apart", async () => {
  const service = Brick.Service("pair");
  service.action({
    name: "echo",
    input: Schema.Struct({ secret: Brick.Sensitive(Schema.String) }),
    execute: ({ input }) =>
      Effect.gen(function* () {
        yield* Effect.sleep("20 millis");
        yield* Effect.log(`seen ${input.secret}`);
      }),
  });
  const app = serve(service);
  const output = await lines(() =>
    Promise.all([
      postJson(app, "/api/pair/echo", { secret: "alpha-secret-111" }),
      postJson(app, "/api/pair/echo", { secret: "bravo-secret-222" }),
    ]),
  );
  expect(output).not.toContain("alpha-secret-111");
  expect(output).not.toContain("bravo-secret-222");
  expect(output.match(/seen \[REDACTED\]/g)).toHaveLength(2);
});

it("marks a sensitive input write-only in OpenAPI", () => {
  const service = Brick.Service("auth");
  service.action({
    name: "connect",
    input: Schema.Struct({
      user: Schema.String,
      password: Brick.Sensitive(Schema.String),
    }),
    execute: () => Effect.succeed(1),
  });
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  const schema =
    spec.paths["/api/auth/connect"].post.requestBody.content["application/json"]
      .schema;
  expect(schema.properties.password.writeOnly).toBe(true);
  expect(schema.properties.user.writeOnly).toBeUndefined();
});

it("leaves an action without sensitive fields alone", async () => {
  const service = Brick.Service("plain");
  const action = service.action({
    name: "plain",
    output: Schema.Struct({ id: Schema.String }),
    execute: () => Effect.succeed({ id: "x" }),
  });
  expect(await Effect.runPromise(action.run())).toEqual({ id: "x" });
});

it("tells an array item that cannot be removed apart from a record value, which can", () => {
  const service = Brick.Service("records");
  expect(() =>
    service.action({
      name: "items",
      output: Schema.Array(Brick.Sensitive(Schema.String)),
      execute: () => Effect.succeed([] as readonly string[]),
    }),
  ).toThrow(/an array item cannot be absent/);
  const values = service.action({
    name: "values",
    output: Schema.Record(Schema.String, Brick.Sensitive(Schema.String)),
    execute: () => Effect.succeed({ a: TOKEN } as Record<string, string>),
  });
  return expect(Effect.runPromise(values.run())).resolves.toEqual({});
});

it("follows a Sensitive field into a Schema.Class, for its output and its input", async () => {
  class Creds extends Schema.Class<Creds>("Creds")({
    id: Schema.String,
    token: Schema.optionalKey(Brick.Sensitive(Schema.String)),
  }) {}
  class Login extends Schema.Class<Login>("Login")({
    user: Schema.String,
    password: Brick.Sensitive(Schema.String),
  }) {}
  const service = Brick.Service("classes");
  const read = service.action({
    name: "read",
    output: Creds,
    execute: () => Effect.succeed(new Creds({ id: "a", token: TOKEN })),
  });
  service.action({
    name: "login",
    input: Login,
    execute: ({ input }) =>
      Effect.gen(function* () {
        yield* Effect.log(`login with ${input.password}`);
        return yield* new Brick.InternalServerError({
          message: `bad ${input.password}`,
        });
      }),
  });
  const app = serve(service);
  const response = await postJson(app, "/api/classes/read");
  expect(await response.json()).toEqual({ id: "a" });
  expect(JSON.stringify(await Effect.runPromise(read.run()))).not.toContain(
    TOKEN,
  );
  const failed = await lines(async () => {
    const login = await postJson(app, "/api/classes/login", {
      user: "a",
      password: "hunter2-hunter2",
    });
    expect(await login.text()).not.toContain("hunter2");
  });
  expect(failed).not.toContain("hunter2");
});

it("asks for each row's reveal at once, not one round trip after another", async () => {
  let live = 0;
  let most = 0;
  const service = Brick.Service("rows");
  const action = service.action({
    name: "list",
    output: Schema.Array(
      Schema.Struct({
        id: Schema.Number,
        secret: Schema.optionalKey(Brick.Sensitive(Schema.String)),
      }),
    ),
    reveal: ({ field }) =>
      Effect.gen(function* () {
        live++;
        most = Math.max(most, live);
        yield* Effect.sleep("10 millis");
        live--;
        return field !== "/2/secret";
      }),
    execute: () =>
      Effect.succeed(
        [0, 1, 2, 3].map((id) => ({ id, secret: `secret-${id}` })),
      ),
  });
  expect(await Effect.runPromise(action.run())).toEqual([
    { id: 0, secret: "secret-0" },
    { id: 1, secret: "secret-1" },
    { id: 2 },
    { id: 3, secret: "secret-3" },
  ]);
  expect(most).toBeGreaterThan(1);
});

it("removes a field marked only in a plugin action's runtime output", async () => {
  const service = Brick.Service("plugged");
  const api = service.use(
    Brick.ServicePlugin({
      name: "runtime",
      setup: ({ routes }) => ({
        go: routes.action({
          name: "go",
          method: "POST",
          path: "/go",
          output: Schema.Struct({ id: Schema.String }),
          runtimeOutput: Schema.Struct({
            id: Schema.String,
            secret: Schema.optionalKey(Brick.Sensitive(Schema.String)),
          }),
          execute: () =>
            Effect.succeed({ id: "a", secret: TOKEN } as { id: string }),
        }),
      }),
    }),
  );
  expect(await Effect.runPromise(api.go.run())).toEqual({ id: "a" });
});

const long = <S extends Schema.Top>(schema: S) =>
  (schema as any).check(Schema.isMinLength(8)) as S;
it.each([
  ["a check inside", Brick.Sensitive(long(Schema.String))],
  ["a check added after", long(Brick.Sensitive(Schema.String))],
  ["checks on both sides", long(Brick.Sensitive(long(Schema.String)))],
  ["a brand", Brick.Sensitive(long(Schema.String).pipe(Schema.brand("Key")))],
  ["a null", Schema.NullOr(Brick.Sensitive(long(Schema.String)))],
  [
    "a union",
    Schema.Union([Schema.Number, Brick.Sensitive(long(Schema.String))]),
  ],
] as [string, Schema.Top][])(
  "hides a sensitive field with %s",
  async (_, secret) => {
    const service = Brick.Service("checked");
    service.action({
      name: "get",
      public: true,
      output: Schema.Struct({
        id: Schema.String,
        secret: Schema.optionalKey(secret),
      }) as any,
      execute: () => Effect.succeed({ id: "a", secret: TOKEN }),
    });
    service.action({
      name: "set",
      public: true,
      input: Schema.Struct({ secret }) as any,
      execute: ({ input }: any) =>
        Effect.fail(new Brick.BadRequest({ message: `bad ${input.secret}` })),
    });
    const app = serve(service);
    const got = await postJson(app, "/api/checked/get", {});
    expect(await got.json()).toEqual({ id: "a" });
    const refused = await postJson(app, "/api/checked/set", { secret: TOKEN });
    expect(await refused.json()).toMatchObject({ message: "bad [REDACTED]" });
  },
);

const DAY = "1990-05-01T00:00:00.000Z";
/** Where a secret can sit in an input, the JSON that puts it there, and the texts an action can make of it. */
const places: [string, Schema.Top, unknown, (value: any) => string[]][] = [
  ["a string", Schema.String, TOKEN, (v) => [v]],
  [
    "a Map's value",
    Schema.ReadonlyMap(Schema.String, Schema.String),
    [["a", TOKEN]],
    (v) => [v.get("a")],
  ],
  [
    "a Map's key",
    Schema.ReadonlyMap(Schema.String, Schema.Number),
    [[TOKEN, 1]],
    (v) => [...v.keys()],
  ],
  ["a Set", Schema.ReadonlySet(Schema.String), [TOKEN], (v) => [...v]],
  [
    "a HashMap's key",
    Schema.HashMap(Schema.String, Schema.Number),
    [[TOKEN, 1]],
    (v) => [...HashMap.keys(v as HashMap.HashMap<string, number>)],
  ],
  [
    "an Option",
    Schema.Option(Schema.String),
    { _tag: "Some", value: TOKEN },
    (v) => [Option.getOrThrow(v as Option.Option<string>)],
  ],
  [
    "a URL",
    Schema.URL,
    `https://ada:${TOKEN}@hooks.example/x`,
    (v) => [String(v), v.password],
  ],
  [
    "a Date",
    Schema.Date,
    DAY,
    (v) => [v.toISOString(), String(v), v.toUTCString(), String(v.getTime())],
  ],
  [
    "a Redacted",
    Schema.Redacted(Schema.String),
    TOKEN,
    (v) => [Redacted.value(v as Redacted.Redacted)],
  ],
  [
    "bytes",
    Schema.Uint8Array,
    btoa(TOKEN),
    (v) => [new TextDecoder().decode(v), Buffer.from(v).toString("base64")],
  ],
  [
    "a record's key",
    Schema.Record(Schema.String, Schema.Number),
    { [TOKEN]: 1 },
    (v) => Object.keys(v),
  ],
  [
    "an encoded form that is not the decoded one",
    Schema.StringFromBase64,
    btoa(TOKEN),
    (v) => [v, btoa(v)],
  ],
  [
    "a mix",
    Schema.ReadonlyMap(
      Schema.String,
      Schema.Array(
        Schema.Record(Schema.String, Schema.Redacted(Schema.String)),
      ),
    ),
    [["a", [{ key_live_1a2b3c: TOKEN }]]],
    (v) =>
      Object.entries(v.get("a")[0]).flatMap(([key, value]) => [
        key,
        Redacted.value(value as Redacted.Redacted),
      ]),
  ],
];

it.each(places)(
  "keeps a secret in %s out of logs, errors, details and traces",
  async (_, schema, json, textsOf) => {
    let texts: string[] = [];
    const service = Brick.Service("places");
    const api = service.action({
      name: "go",
      input: Schema.Struct({ held: Brick.Sensitive(schema) }) as any,
      execute: function* ({ input }: any) {
        texts = textsOf(input.held);
        yield* Effect.log("whole", input);
        for (const text of texts) yield* Effect.log(`as text: ${text}`);
        yield* Effect.annotateCurrentSpan("mine", texts[0]);
        return yield* new Brick.InternalServerError({
          message: `failed for ${texts.join(" and ")}`,
          details: { list: texts, [texts[0]!]: 1 },
        });
      } as any,
    });
    expect(api.name).toBe("go");
    onTestFinished(recordSpans());
    const app = track(
      Brick.App({
        services: [service],
        requestLogging: false,
        docs: false,
      }),
    );
    Brick.spanStore.clear();
    let body = "";
    const output = await lines(async () => {
      const response = await postJson(app, "/api/places/go", { held: json });
      body = await response.text();
    });
    expect(output).toContain("as text: [REDACTED]");
    expect(body).toContain("failed for [REDACTED]");
    const trace = JSON.stringify(Brick.spanStore.spans());
    expect(trace).toContain("failed for [REDACTED]");
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts)
      for (const seen of [output, body, trace])
        expect(seen).not.toContain(text);
  },
);

it("redact() takes what a Map, a Set, a Redacted and a cycle hold", async () => {
  const loop: Record<string, unknown> = { deep: "cycle-secret-111" };
  loop.self = loop;
  const held = new Map<unknown, unknown>([
    ["map-key-secret", new Set([Redacted.make("inner-secret-222"), loop])],
  ]);
  const service = Brick.Service("loaded");
  service.action({
    name: "go",
    input: Schema.Struct({ pin: Brick.Sensitive(Schema.String) }),
    execute: function* () {
      yield* Brick.redact(held);
      yield* Effect.log("map-key-secret inner-secret-222 cycle-secret-111");
    },
  });
  const output = await lines(() =>
    postJson(serve(service), "/api/loaded/go", { pin: "1234" }),
  );
  expect(output).toContain("[REDACTED] [REDACTED] [REDACTED]");
});

it("leaves field names, tags and short keys of a sensitive value readable in other lines", async () => {
  const service = Brick.Service("noise");
  service.action({
    name: "go",
    input: Schema.Struct({
      held: Brick.Sensitive(
        Schema.Struct({
          clientSecret: Schema.String,
          extra: Schema.Record(Schema.String, Schema.String),
          maybe: Schema.Option(Schema.String),
        }),
      ),
    }),
    execute: () =>
      Effect.log("clientSecret is set", {
        _tag: "Some",
        clientSecret: true,
        env: "ok",
        count: 1,
      }),
  });
  const output = await lines(() =>
    postJson(serve(service), "/api/noise/go", {
      held: {
        clientSecret: TOKEN,
        extra: { env: "production-eu" },
        maybe: { _tag: "Some", value: TOKEN },
      },
    }),
  );
  expect(output).toContain("clientSecret is set");
  expect(output).toContain("clientSecret: true");
  expect(output).toContain("env: 'ok'");
  expect(output).toContain("_tag: 'Some'");
  expect(output).not.toContain("[REDACTED]");
});

const Row = Schema.Struct({
  id: Schema.String,
  token: Schema.optionalKey(Brick.Sensitive(Schema.String)),
});
const row = { id: "a", token: TOKEN };

it.each([
  ["a Map", Schema.ReadonlyMap(Schema.String, Row), new Map([["k", row]])],
  ["a Set", Schema.ReadonlySet(Row), new Set([row])],
  ["an Option", Schema.Option(Row), Option.some(row)],
  ["a Chunk", Schema.Chunk(Row), Chunk.make(row)],
  [
    "a record with sensitive keys",
    Schema.Record(Brick.Sensitive(Schema.String), Schema.Number),
    { [TOKEN]: 1 },
  ],
] as [string, Schema.Top, unknown][])(
  "treats a mark inside %s of an output as a mark on all of it",
  async (_, schema, held) => {
    const declare = (output: Schema.Top, reveal?: true) =>
      Brick.Service("held").action({
        name: "get",
        output: output as any,
        reveal,
        execute: () => Effect.succeed({ held }),
      });
    expect(() => declare(Schema.Struct({ held: schema }))).toThrow(
      /field '\/held\/\*(\/token)?' is inside '\/held', which is removed .*make '\/held' optional .*array of rows/,
    );
    const output = Schema.Struct({ held: Schema.optionalKey(schema) });
    const run = (action: Brick.AnyAction, wire?: "json") =>
      Effect.runPromise(
        action.execute({ input: undefined, wire }) as Effect.Effect<unknown>,
      );
    expect(await run(declare(output))).toEqual({});
    expect(await run(declare(output), "json")).toEqual({});
    expect(JSON.stringify(await run(declare(output, true), "json"))).toContain(
      TOKEN,
    );
  },
);

it("removes a sensitive output field that has another name on the wire", async () => {
  const service = Brick.Service("renamed");
  service.action({
    name: "get",
    output: Row.pipe(Schema.encodeKeys({ token: "access_token" })),
    execute: () => Effect.succeed(row),
  });
  const response = await postJson(serve(service), "/api/renamed/get");
  expect(await response.json()).toEqual({ id: "a" });
});

it("does not check again what a rule of the whole output needed the removed field for", async () => {
  const service = Brick.Service("rules");
  service.action({
    name: "get",
    output: Schema.Struct({
      id: Schema.String,
      token: Schema.optionalKey(Brick.Sensitive(Schema.String)),
      url: Schema.optionalKey(Schema.String),
    }).check(
      Schema.makeFilter(
        (value) => value.token !== undefined || value.url !== undefined,
      ),
    ),
    execute: () => Effect.succeed(row),
  });
  service.action({
    name: "broken",
    output: Schema.Struct({
      id: Schema.String.check(Schema.isMinLength(3)),
      token: Schema.optionalKey(Brick.Sensitive(Schema.String)),
    }),
    execute: () => Effect.succeed(row),
  });
  const app = serve(service);
  const response = await postJson(app, "/api/rules/get");
  expect([response.status, await response.json()]).toEqual([200, { id: "a" }]);
  expect((await postJson(app, "/api/rules/broken")).status).toBe(500);
});

const upper = SchemaTransformation.transform<string, string>({
  decode: (text) => text.toUpperCase(),
  encode: (text) => text.toLowerCase(),
});
const FromSecret = Brick.Sensitive(Schema.String).pipe(
  Schema.decodeTo(Schema.String, upper),
);

it("takes a mark on what a value decodes from as a mark on the value", async () => {
  const service = Brick.Service("from");
  service.action({
    name: "get",
    tool: { description: "Get it" },
    output: Schema.Struct({
      id: Schema.String,
      token: Schema.optionalKey(FromSecret),
    }),
    execute: () => Effect.succeed({ id: "a", token: TOKEN.toUpperCase() }),
  } as any);
  service.action({
    name: "set",
    input: Schema.Struct({ token: FromSecret }),
    execute: ({ input }) =>
      Effect.log(`${input.token} or ${input.token.toLowerCase()}`),
  });
  const app = serve(service);
  const response = await postJson(app, "/api/from/get");
  expect(await response.json()).toEqual({ id: "a" });
  const output = await lines(() =>
    postJson(app, "/api/from/set", { token: TOKEN }),
  );
  expect(output).toContain("[REDACTED] or [REDACTED]");

  const PlainRow = Schema.Struct({
    id: Schema.String,
    token: Schema.optionalKey(Schema.String),
  });
  expect(() =>
    service.action({
      name: "rows",
      output: Row.pipe(Schema.decodeTo(PlainRow)),
      execute: () => Effect.succeed(row),
    }),
  ).toThrow(
    /marks '\/token', which the decoded schema does not: mark the field there too/,
  );
  expect(() =>
    Brick.Service("told", {
      events: { sent: Schema.Struct({ token: FromSecret }) },
    }),
  ).toThrow("marks '/token' Sensitive");
});

it("hides a secret in the action's own span, in names, keys and links, and takes that off with the call", async () => {
  const held = "span-secret-9876";
  const service = Brick.Service("spans");
  const go = service.action({
    name: "go",
    input: Schema.Struct({ held: Brick.Sensitive(Schema.String) }),
    execute: ({ input }) =>
      Effect.annotateCurrentSpan(`key ${input.held}`, input.held).pipe(
        Effect.andThen(
          Effect.void.pipe(
            Effect.withSpan(`inner ${input.held}`, {
              attributes: { [`k ${input.held}`]: input.held },
              links: [
                {
                  span: Tracer.externalSpan({ traceId: "1", spanId: "2" }),
                  attributes: { why: input.held },
                },
              ],
            }),
          ),
        ),
      ),
  });
  const made: Tracer.Span[] = [];
  const keeping = Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options);
      made.push(span);
      return span;
    },
  });
  const nested = service.action({
    name: "outer",
    execute: function* () {
      yield* go.run({ held });
      yield* Effect.annotateCurrentSpan("after", held);
    },
  });
  await Effect.runPromise(
    nested.run().pipe(Effect.withSpan("root"), Effect.withTracer(keeping)),
  );
  const seen = made.map((span) => ({
    name: span.name,
    attributes: [...span.attributes],
    links: span.links.map((link) => link.attributes),
  }));
  expect(seen.map(({ name }) => name)).toContain("inner [REDACTED]");
  expect(JSON.stringify(seen).split(held)).toHaveLength(2);
  expect(JSON.stringify(seen)).toContain(JSON.stringify(["after", held]));
  expect(JSON.stringify(seen)).toContain('["key [REDACTED]","[REDACTED]"]');
});

it("hides a secret in log annotations and log spans, and as a URL has it", async () => {
  const held = "note secret/9876";
  const seen: unknown[] = [];
  const keeping = Logger.make(({ message, fiber }) => {
    seen.push([
      message,
      fiber.getRef(References.CurrentLogAnnotations),
      fiber.getRef(References.CurrentLogSpans),
    ]);
  });
  const service = Brick.Service("notes");
  service.action({
    name: "go",
    input: Schema.Struct({
      held: Brick.Sensitive(Schema.String),
      hook: Brick.Sensitive(Schema.URL),
    }),
    execute: ({ input }) =>
      Effect.log(
        `GET /x/${encodeURIComponent(input.held)} ${input.hook.pathname}`,
      ).pipe(
        Effect.annotateLogs("note", input.held),
        Effect.withLogSpan(input.held),
      ),
  });
  const app = track(
    Brick.App({
      services: [service],
      requestLogging: false,
      docs: false,
      layer: Logger.layer([keeping]) as Layer.Layer<never>,
    }),
  );
  await postJson(app, "/api/notes/go", {
    held,
    hook: "https://hooks.example/services/T0/B0",
  });
  const text = JSON.stringify(seen);
  expect(text).toContain("GET /x/[REDACTED] [REDACTED]");
  expect(text).toContain('"note":"[REDACTED]"');
  expect(text).not.toContain("secret/9876");
});

it("registers only the marked parts of a container", async () => {
  const service = Brick.Service("staff");
  service.action({
    name: "go",
    input: Schema.Struct({
      people: Schema.ReadonlyMap(
        Schema.String,
        Schema.Struct({
          department: Schema.String,
          pin: Brick.Sensitive(Schema.String),
        }),
      ),
    }),
    execute: ({ input }) =>
      Effect.log(
        `customer in Engineering not found ${input.people.get("customer")!.pin}`,
      ),
  });
  const output = await lines(() =>
    postJson(serve(service), "/api/staff/go", {
      people: [["customer", { department: "Engineering", pin: TOKEN }]],
    }),
  );
  expect(output).toContain("customer in Engineering not found [REDACTED]");
});

it("names a cure that works when the output itself holds the mark", () => {
  const declare = (output: Schema.Top) => () =>
    Brick.Service("root").action({
      name: "get",
      output: output as any,
      execute: () => Effect.succeed(row),
    });
  expect(declare(Schema.ReadonlyMap(Schema.String, Row))).toThrow(
    /field '\/\*\/token' is inside '\/'.*the output itself cannot be, so return a struct/,
  );
  expect(
    declare(
      Schema.Struct({
        rows: Schema.optionalKey(Schema.ReadonlyMap(Schema.String, Row)),
      }),
    ),
  ).not.toThrow();
  expect(declare(Schema.Array(Row))).not.toThrow();
});

it("refuses a mark in a socket's events, which would send it as it is", () => {
  const Secret = Schema.Struct({ token: Brick.Sensitive(Schema.String) });
  const socket = (input: object, output: object) => () =>
    declareSocket(Brick.Service("live"), {
      name: "feed",
      input,
      output,
      handlers: Object.fromEntries(
        Object.keys(input).map((event) => [event, () => Effect.void]),
      ),
    } as any);
  expect(() =>
    rawSocket(Brick.Service("raw"), {
      name: "feed",
      schema: Secret,
      message: () => Effect.void,
    } as any),
  ).toThrow("the schema marks '/token'");
  expect(socket({ say: Secret }, {})).toThrow("event \"say\" marks '/token'");
  expect(socket({}, { said: Secret })).toThrow("event \"said\" marks '/token'");
});

const Coded = Brick.Sensitive(Schema.StringFromBase64);
it.each([
  ["a Map", Schema.ReadonlyMap(Schema.String, Coded), [["a", btoa(TOKEN)]]],
  ["a Set", Schema.ReadonlySet(Coded), [btoa(TOKEN)]],
  ["an Option", Schema.Option(Coded), { _tag: "Some", value: btoa(TOKEN) }],
  [
    "a Map of an Option of rows",
    Schema.ReadonlyMap(
      Schema.String,
      Schema.Option(Schema.Struct({ id: Schema.String, code: Coded })),
    ),
    [["a", { _tag: "Some", value: { id: "a", code: btoa(TOKEN) } }]],
  ],
  [
    "a Map, on the encoded side",
    Schema.ReadonlyMap(Schema.String, FromSecret),
    [["a", TOKEN]],
  ],
] as [string, Schema.Top, unknown][])(
  "hides both forms of a marked part of %s",
  async (place, schema, held) => {
    const service = Brick.Service("parts");
    service.action({
      name: "go",
      input: Schema.Struct({ held: schema }) as any,
      execute: () =>
        Effect.log(
          `forms ${TOKEN} ${place.endsWith("side") ? TOKEN.toUpperCase() : btoa(TOKEN)}`,
        ),
    });
    const output = await lines(() =>
      postJson(serve(service), "/api/parts/go", { held }),
    );
    expect(output).toContain("forms [REDACTED] [REDACTED]");
  },
);

const getOnly = (output: Schema.Top, value: unknown, reveal?: any) => {
  const service = Brick.Service("shape");
  service.action({
    name: "get",
    output: output as any,
    reveal,
    execute: () => Effect.succeed(value),
  });
  return postJson(serve(service), "/api/shape/get").then((r) => r.json());
};

it("removes a sensitive field that a getter or a prototype gives", async () => {
  class User {
    id = "a";
    get token() {
      return TOKEN;
    }
  }
  class Kept extends Schema.Class<Kept>("Kept")({
    id: Schema.String,
    token: Schema.optionalKey(Brick.Sensitive(Schema.String)),
  }) {}
  const kept = Object.create(
    Object.defineProperty(Object.create(Kept.prototype), "token", {
      get: () => TOKEN,
    }),
    { id: { value: "a" } },
  );
  const never = () => Effect.succeed(false);
  for (const reveal of [undefined, never]) {
    expect(await getOnly(Row, new User(), reveal)).toEqual({ id: "a" });
    expect(await getOnly(Row, Object.create(row), reveal)).toEqual({ id: "a" });
    expect(await getOnly(Kept, kept, reveal)).toEqual({ id: "a" });
    expect(
      await getOnly(Schema.Struct({ rows: Schema.Array(Row) }), {
        rows: [new User()],
      }),
    ).toEqual({ rows: [{ id: "a" }] });
  }
});

it("asks for a mark at the same place on both sides of a decodeTo, whichever constant marks it", async () => {
  const Secret = Brick.Sensitive(Schema.String);
  const fields = (password: Schema.Top) =>
    Schema.Struct({
      user: Schema.String,
      password: Schema.optionalKey(password as typeof Schema.String),
      apiKey: Schema.optionalKey(Secret),
    });
  const held = { user: "ada", password: TOKEN, apiKey: "other-secret-1" };
  expect(() =>
    getOnly(fields(Secret).pipe(Schema.decodeTo(fields(Schema.String))), held),
  ).toThrow(/marks '\/password'.*mark the field there too/);
  // The cure works, and so does a class.
  expect(
    await getOnly(fields(Secret).pipe(Schema.decodeTo(fields(Secret))), held),
  ).toEqual({ user: "ada" });
  class Account extends Schema.Class<Account>("Account")(
    fields(Brick.Sensitive(Schema.String)).fields,
  ) {}
  expect(
    await getOnly(
      Schema.Struct({
        account: Schema.optionalKey(
          fields(Secret).pipe(
            Schema.encodeKeys({ apiKey: "api_key" }),
            Schema.decodeTo(Account),
          ),
        ),
      }),
      { account: new Account(held) },
    ),
  ).toEqual({ account: { user: "ada" } });
});

it("answers from the branch of a union that the whole value took", async () => {
  const has = (key: string) =>
    Schema.makeFilter((value: any) => value[key] !== undefined);
  const Full = Schema.Struct({ ...Row.fields, name: Schema.String }).check(
    has("token"),
  );
  const Bare = Schema.Struct({ id: Schema.String });
  const whole = { ...row, name: "Ada" };
  const left = { id: "a", name: "Ada" };
  expect(await getOnly(Schema.Union([Full, Bare]), whole)).toEqual(left);
  expect(
    await getOnly(
      Schema.Struct({
        rows: Schema.Array(
          Schema.Union([Bare.check(has("missing")), Full, Bare]),
        ),
      }).pipe(Schema.encodeKeys({ rows: "items" })),
      { rows: [whole, { id: "b" }] },
    ),
  ).toEqual({ items: [left, { id: "b" }] });
});

it("hides a secret that a URL escapes in any way, in the span of a request too, and bytes in details", async () => {
  const held = "note é secret/98+76";
  const upstream = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  onTestFinished(() => upstream.stop(true));
  const service = Brick.Service("urls");
  service.action({
    name: "go",
    input: Schema.Struct({
      held: Brick.Sensitive(Schema.String),
      bytes: Brick.Sensitive(Schema.Uint8Array),
    }),
    execute: function* ({ input }) {
      const path = encodeURIComponent(input.held);
      for (const text of [
        path,
        path.toLowerCase(),
        encodeURI(input.held),
        new URLSearchParams({ q: input.held }).toString(),
        `%FF${path}%C3`,
      ])
        yield* Effect.log(`before ${text} after 100% + 1`);
      yield* HttpClient.get(
        `http://localhost:${upstream.port}/x/${path}?q=${path}`,
      ).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie);
      return yield* new Brick.BadRequest({
        details: { bytes: input.bytes, size: 1 },
      });
    },
  });
  onTestFinished(recordSpans());
  const app = track(
    Brick.App({
      services: [service],
      requestLogging: false,
      docs: false,
    }),
  );
  Brick.spanStore.clear();
  let body: any;
  const output = await lines(async () => {
    const response = await postJson(app, "/api/urls/go", {
      held,
      bytes: btoa(TOKEN),
    });
    body = await response.json();
  });
  expect(
    output.match(/before (q=|%FF)?\[REDACTED\](%C3)? after 100% \+ 1/g),
  ).toHaveLength(5);
  expect(body.details).toEqual({ bytes: "[REDACTED]", size: 1 });
  const trace = JSON.stringify(Brick.spanStore.spans());
  expect(trace.match(/\/x\/\[REDACTED\]/g)?.length).toBeGreaterThan(1);
  expect(
    decodeURIComponent(trace.replace(/%(?![0-9a-f]{2})/gi, "")),
  ).not.toContain("secret/98");
});

it("takes a recursive class or renamed struct without a mark as it is", async () => {
  class Tree extends Schema.Class<Tree>("Tree")({
    id: Schema.String,
    next: Schema.optionalKey(
      Schema.suspend((): Schema.Codec<Tree> => Tree as any),
    ),
  }) {}
  expect(
    await getOnly(Tree, new Tree({ id: "a", next: new Tree({ id: "b" }) })),
  ).toEqual({ id: "a", next: { id: "b" } });
});

it("removes a field of the last item of a tuple with a rest", async () => {
  const output = Schema.TupleWithRest(Schema.Tuple([Schema.Number]), [
    Schema.Union([Schema.String.check(Schema.isMinLength(2)), Schema.Boolean]),
    Row,
  ]);
  expect(await getOnly(output, [1, "ab", true, row])).toEqual([
    1,
    "ab",
    true,
    { id: "a" },
  ]);
});

const Encrypted = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect<string, string>({
      decode: (text) => Effect.as(Effect.sleep(1), text.slice(4, -1)),
      encode: (text) => Effect.as(Effect.sleep(1), `ENC(${text})`),
    }),
  ),
);

it("takes the branch of a union whose encoding has to wait", async () => {
  const withToken = Schema.makeFilter(
    (value: { token?: string }) => value.token !== undefined,
  );
  const Account = Schema.Union([
    Schema.Struct({
      iban: Encrypted,
      token: Schema.optionalKey(Brick.Sensitive(Schema.String)),
    }).check(withToken),
    Schema.Struct({ iban: Schema.String }),
  ]);
  const held = { iban: "DE89", token: TOKEN };
  expect(await getOnly(Account, held)).toEqual({ iban: "ENC(DE89)" });
  const Stored = Schema.Struct({ account: Account, note: Encrypted });
  expect(
    await getOnly(Stored.pipe(Schema.encodeKeys({ account: "stored" })), {
      account: held,
      note: "n",
    }),
  ).toEqual({ stored: { iban: "ENC(DE89)" }, note: "ENC(n)" });
  const waiting = SchemaTransformation.transformEffect<any, any>({
    decode: (value) => Effect.as(Effect.sleep(1), value),
    encode: (value) => Effect.as(Effect.sleep(1), value),
  });
  expect(
    await getOnly(
      Schema.Struct({ account: Schema.toEncoded(Account) as any }).pipe(
        Schema.decodeTo(Schema.Struct({ account: Account }) as any, waiting),
      ),
      { account: held },
    ),
  ).toEqual({ account: { iban: "ENC(DE89)" } });
});

it("removes a sensitive field that the encoding of another field writes, unless it is revealed", async () => {
  const Hinted = Schema.Struct({
    hint: Schema.String,
    token: Schema.optionalKey(Brick.Sensitive(Schema.String)),
  });
  const output = Hinted.pipe(
    Schema.decodeTo(
      Hinted,
      SchemaTransformation.transform<any, any>({
        decode: (value) => value,
        encode: ({ hint }) => ({ hint: "h", token: `made of ${hint}` }),
      }),
    ),
  );
  const rows = Schema.Struct({ rows: Schema.Array(output) });
  const held = { hint: TOKEN, token: TOKEN };
  expect(await getOnly(rows, { rows: [held, { hint: TOKEN }] })).toEqual({
    rows: [{ hint: "h" }, { hint: "h" }],
  });
  const second = ({ field }: { field: string }) =>
    Effect.succeed(field === "/rows/1/token");
  expect(await getOnly(rows, { rows: [held, held] }, second)).toEqual({
    rows: [{ hint: "h" }, { hint: "h", token: `made of ${TOKEN}` }],
  });
});
