import { expect, it, spyOn } from "bun:test";
import { format } from "node:util";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { postJson, track } from "./helpers";

const TOKEN = "tok_live_4f9a8b7c6d5e";

const Credential = Schema.Struct({
  id: Schema.String,
  accessToken: Schema.optionalKey(Brick.Sensitive(Schema.String)),
});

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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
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
      execute: () => Effect.succeed({ id: "a", secret: TOKEN }) as any,
    });
    service.action({
      name: "set",
      public: true,
      input: Schema.Struct({ secret }) as any,
      execute: ({ input }: any) =>
        Effect.fail(new Brick.BadRequest({ message: `bad ${input.secret}` })),
    });
    const app = track(
      Brick.App({ services: [service], requestLogging: false, docs: false }),
    );
    const got = await postJson(app, "/api/checked/get", {});
    expect(await got.json()).toEqual({ id: "a" });
    const refused = await postJson(app, "/api/checked/set", { secret: TOKEN });
    expect(await refused.json()).toMatchObject({ message: "bad [REDACTED]" });
  },
);
