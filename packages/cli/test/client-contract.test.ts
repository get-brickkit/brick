import { beforeEach, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as Brick from "@brickkit/core";
import { createBrickClient } from "@brickkit/core/client";
import { Effect, Schema } from "effect";
import { generateClientContract } from "../src/client-contract";
import { tempProject } from "./helpers";

beforeEach(Brick.resetGlobalRegistry);

const root = resolve(import.meta.dir, "../../..");

async function checkTypes(dir: string, types: string): Promise<void> {
  await Bun.write(join(dir, "types.ts"), types);
  await Bun.write(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      extends: join(root, "tsconfig.json"),
      compilerOptions: { noEmit: true },
      include: ["*.ts"],
    }),
  );
  const proc = Bun.spawn(
    [
      process.execPath,
      "x",
      "--no-install",
      "tsc",
      "-p",
      join(dir, "tsconfig.json"),
    ],
    { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
  );
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(out + err).toBe("");
  expect(code).toBe(0);
}

async function checkContractTypes(
  source: string,
  types: string,
): Promise<void> {
  const dir = await tempProject("contract-types");
  try {
    await Bun.write(join(dir, "contract.ts"), source);
    await checkTypes(dir, types);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The same app with the JSON Schema of some actions' outputs replaced, keyed
 * `service.action`: a schema Effect never writes itself, such as references the
 * document cannot resolve and ones that need escaping.
 */
function withOutputs<T extends ReturnType<typeof Brick.App>>(
  app: T,
  outputs: Record<string, unknown>,
): T {
  const source = app.clientContract();
  return Object.assign(Object.create(app), {
    clientContract: () => ({
      ...source,
      actions: source.actions.map((entry) => {
        const key = `${entry.service}.${entry.name}`;
        return key in outputs ? { ...entry, output: outputs[key] } : entry;
      }),
    }),
  });
}

it("generates a typed browser contract from two services without an action list", async () => {
  const dir = await tempProject("client-test");
  try {
    const output = join(dir, "contract.ts");
    const app = (await import("./fixtures/client-app")).default;
    await Bun.write(output, generateClientContract(app));
    const { contract } = await import(output);
    expect(Object.keys(contract)).toEqual(["records", "users"]);
    expect(Object.keys(contract.records)).toEqual(["get_value", "search"]);
    expect(Object.keys(contract.users)).toEqual(["profile", "update"]);
    expect(contract.records.get_value.config).toEqual({
      path: "/v2/records/:doctype/value",
      method: "POST",
    });
    expect(contract.records.search.config.path).toBe("/v2/records/search");
    expect(JSON.stringify(contract)).not.toContain("execute");

    const bundle = await Bun.build({
      entrypoints: [output],
      target: "browser",
    });
    expect(bundle.success).toBe(true);
    const browserSource = await bundle.outputs[0]!.text();
    expect(browserSource).not.toContain("__backend_only__");
    // The bundler drops the namespace, so look for the function it would call.
    expect(browserSource).not.toMatch(/function Service\b/);
    expect(browserSource).not.toContain("bun:sqlite");

    await checkTypes(
      dir,
      `
import { createBrickClient, type InferActionErrorCodes } from "@brickkit/core/client";
import { contract, type AppContract } from "./contract";
const api = createBrickClient<AppContract>({ baseUrl: "http://localhost", contract });
const inferred = createBrickClient({ baseUrl: "http://localhost", contract });
const inferredValue: Promise<string> = inferred.records.get_value({ doctype: "CRMDeal", fields: [] });
// @ts-expect-error Inference preserves input types without an explicit generic.
inferred.records.get_value({ doctype: "Other", fields: [] });
const value: Promise<string> = api.records.get_value({ doctype: "CRMDeal", fields: ["name"] });
const search: Promise<string[]> = api.records.search({ term: "hello" });
const profile: Promise<{ id: string; roles: ("admin" | "member")[] }> = api.users.profile.get({ id: "u1" });
const update: Promise<boolean> = api.users.update({ id: "u1", name: "Sam" });
const code: InferActionErrorCodes<AppContract["records"]["get_value"]> = "MISSING";
// @ts-expect-error Missing fields.
api.records.get_value({ doctype: "CRMDeal" });
// @ts-expect-error Invalid doctype literal.
api.records.get_value({ doctype: "Other", fields: [] });
// @ts-expect-error Wrong input type.
api.records.search({ term: 42 });
// @ts-expect-error Non-HTTP tools are absent.
api.records.private_tool();
// @ts-expect-error Unknown action.
api.users.missing();

// The contract also types useService on the server.
import type { Effect } from "effect";
import * as Brick from "@brickkit/core";
const records = Brick.useService(Brick.Service("records"), { from: "users" });
const viaService: Effect.Effect<string, Brick.BrickError | Error> = records.get_value({ doctype: "CRMDeal", fields: [] });
// @ts-expect-error A renamed action is a compile error.
records.getValue({ doctype: "CRMDeal", fields: [] });
// @ts-expect-error So is a changed input.
records.search({ term: 42 });
const users = Brick.useService(Brick.Service("users"));
const nested: Effect.Effect<{ id: string; roles: ("admin" | "member")[] }, Brick.BrickError | Error> = users.profile.get({ id: "u1" });
`,
    );

    const calls: { url: string; init?: RequestInit }[] = [];
    const api = createBrickClient<any>({
      baseUrl: "http://localhost",
      contract,
      fetch: (url, init) => {
        calls.push({ url: String(url), init });
        return app.handle(new Request(url, init));
      },
    });
    expect(
      await api.records.get_value({ doctype: "CRMDeal", fields: ["name"] }),
    ).toBe("CRMDeal:name");
    expect(calls[0]!.url).toBe("http://localhost/v2/records/CRMDeal/value");
    expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({
      fields: ["name"],
    });
    expect(await api.records.search({ term: "hello" })).toEqual(["hello"]);
    expect(await api.users.profile.get({ id: "a b", details: true })).toEqual({
      id: "a b",
      roles: ["member"],
    });
    expect(calls[2]!.url).toBe("http://localhost/v2/users/a%20b?details=true");
    expect(await api.users.update({ id: "u1", name: "Sam" })).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

it("rejects ambiguous namespaces and unsupported schemas instead of silently weakening types", () => {
  const service = Brick.Service("records");
  service.action({ name: "lookup", execute: () => Effect.succeed("ok") });
  service.action({
    name: "lookup.detail",
    execute: () => Effect.succeed("ok"),
  });
  expect(() =>
    generateClientContract(
      Brick.App({ services: [service], requestLogging: false }),
    ),
  ).toThrow("namespace collision");
  const unsupported = Brick.Service("unsupported");
  unsupported.action({
    name: "ref",
    input: Schema.String,
    execute: () => Effect.succeed("ok"),
  });
  const app = withOutputs(
    Brick.App({ services: [unsupported], requestLogging: false }),
    { "unsupported.ref": { $ref: "Missing" } },
  );
  expect(() => generateClientContract(app)).toThrow(
    "unresolved schema reference 'Missing'",
  );
});

it("resolves recursive schemas and local references without weakening client types", async () => {
  const json = Schema.Json;
  const service = Brick.Service("crm");
  service.action({
    name: "crm_get_fields_layout",
    input: Schema.Struct({ filters: json }),
    output: Schema.Struct({
      tabs: Schema.Array(
        Schema.Struct({
          sections: Schema.Array(
            Schema.Struct({
              columns: Schema.Array(
                Schema.Struct({
                  fields: Schema.Array(Schema.Struct({ link_filters: json })),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
    execute: () => Effect.succeed({ tabs: [] }),
  });
  interface Tree {
    readonly value: number;
    readonly children: ReadonlyArray<Tree>;
  }
  // Another document that names its definition `Json` too must not resolve to the JSON union.
  const Tree: Schema.Codec<Tree> = Schema.Struct({
    value: Schema.Number,
    children: Schema.Array(Schema.suspend((): Schema.Codec<Tree> => Tree)),
  }).annotate({ identifier: "Json" });
  service.action({
    name: "tree",
    output: Tree,
    execute: () => Effect.succeed({ value: 1, children: [] }),
  });
  service.action({
    name: "local",
    output: Schema.String,
    execute: () => Effect.succeed("ok"),
  });
  // Forward references, mutual recursion, and escaped JSON Pointer segments.
  const app = withOutputs(
    Brick.App({ services: [service], requestLogging: false }),
    {
      "crm.local": {
        $ref: "#/$defs/a~1b~0c",
        $defs: {
          "a/b~c": {
            type: "object",
            properties: { next: { $ref: "#/$defs/other" } },
          },
          other: {
            type: "object",
            properties: {
              value: { type: "string" },
              next: { $ref: "#/$defs/a~1b~0c" },
            },
            required: ["value"],
          },
        },
      },
    },
  );
  const source = generateClientContract(app);
  expect(source).toContain("export type BrickJson =");
  expect(source).toContain("Array<BrickJson>");
  expect(source).toContain("{ [key: string]: BrickJson }");
  expect(source.split("export type AppContract")[0]).not.toContain("unknown");

  await checkContractTypes(
    source,
    `
import { createBrickClient } from "@brickkit/core/client";
import { contract } from "./contract";
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
const api = createBrickClient({ baseUrl: "http://localhost", contract });
api.crm.crm_get_fields_layout({ filters: { nested: [null, true, 1, "hello", { deeper: [] }] } });
// @ts-expect-error Functions are not JSON values, even deep inside a recursive branch.
api.crm.crm_get_fields_layout({ filters: { nested: [{ invalid: () => 1 }] } });
// @ts-expect-error Undefined is not a JSON value.
api.crm.crm_get_fields_layout({ filters: { nested: undefined } });
async function check() {
  const layout = await api.crm.crm_get_fields_layout({ filters: null });
  const filters: JsonValue = layout.tabs[0]!.sections[0]!.columns[0]!.fields[0]!.link_filters;
  // @ts-expect-error The generated union must not be any.
  const invalid: string = filters;
  const tree = await api.crm.tree();
  const value: number = tree.children[0]!.children[0]!.value;
  // @ts-expect-error Recursive tree values remain numbers.
  const wrong: string = tree.children[0]!.value;
  const local = await api.crm.local();
  const text: string | undefined = local.next?.next?.next?.value;
}
`,
  );
}, 120_000);

it("reports missing local reference targets with the action name", () => {
  const service = Brick.Service("refs");
  service.action({
    name: "missing",
    output: Schema.String,
    execute: () => Effect.succeed("ok"),
  });
  const app = withOutputs(
    Brick.App({ services: [service], requestLogging: false }),
    { "refs.missing": { $ref: "#/$defs/Missing", $defs: {} } },
  );
  expect(() => generateClientContract(app)).toThrow(
    "Brick client: cannot generate 'refs.missing': unresolved schema reference '#/$defs/Missing'",
  );
});

it("shares profitable transport shapes across actions while preserving exact filter types", async () => {
  const operator = Schema.Literals([
    "=",
    "!=",
    ">",
    ">=",
    "<",
    "<=",
    "like",
    "not like",
    "in",
    "not in",
    "is",
    "between",
  ]);
  const condition = (bounded: boolean) => {
    const scalar = Schema.NullOr(
      bounded ? Schema.String.check(Schema.isMaxLength(140)) : Schema.String,
    );
    const operand = Schema.Union([
      scalar,
      Schema.Array(scalar),
      Schema.Literal("set"),
      Schema.Literal("not set"),
    ]);
    return Schema.Union([scalar, Schema.Tuple([operator, operand])]);
  };
  const service = Brick.Service("filters");
  for (let i = 0; i < 12; i++) {
    service.action({
      name: `query${i}`,
      input: Schema.Struct({
        name: Schema.optionalKey(condition(false)),
        creation: condition(true),
        choice: Schema.Union([
          Schema.Struct({ kind: Schema.Literal("text"), value: Schema.String }),
          Schema.Struct({
            kind: Schema.Literal("count"),
            value: Schema.Number,
          }),
        ]),
      }),
      output: Schema.Array(condition(i % 2 === 0)),
      execute: () => Effect.succeed([]),
    });
  }
  const app = Brick.App({ services: [service], requestLogging: false });
  const source = generateClientContract(app);
  expect(generateClientContract(app)).toBe(source);
  expect(source.match(/"not like"/g)).toHaveLength(1);
  expect(source).toContain("export type BrickSchema_");
  expect(source).not.toMatch(/export type \w+ = (string|number|null);/);
  expect(source).not.toContain("\0");
  // A literal that resembles source or an internal marker must remain a literal.
  const odd = "BrickSchema_abc | string\0";
  service.action({
    name: "odd",
    output: Schema.Literal(odd),
    execute: () => Effect.succeed(odd as typeof odd),
  });
  expect(
    generateClientContract(
      Brick.App({ services: [service], requestLogging: false }),
    ),
  ).toContain(JSON.stringify(odd));
  await checkContractTypes(
    source,
    `
import type { InferActionInput, InferActionOutput } from "@brickkit/core/client";
import type { AppContract } from "./contract";
type Operator = "=" | "!=" | ">" | ">=" | "<" | "<=" | "like" | "not like" | "in" | "not in" | "is" | "between";
type Scalar = string | null;
type Condition = Scalar | [Operator, Scalar | Scalar[] | "set" | "not set"];
type Expected = {
  name?: Condition;
  creation: Condition;
  choice: { kind: "text"; value: string } | { kind: "count"; value: number };
};
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type Input = Assert<Equal<InferActionInput<AppContract["filters"]["query0"]>, Expected>>;
type Output = Assert<Equal<InferActionOutput<AppContract["filters"]["query11"]>, Condition[]>>;
`,
  );
}, 120_000);

it("keeps small fragments inline and generated alias names stable as unrelated actions are added", () => {
  const service = Brick.Service("small");
  service.action({
    name: "one",
    input: Schema.Struct({
      a: Schema.String,
      b: Schema.String,
      c: Schema.NullOr(Schema.String),
    }),
    execute: () => Effect.succeed(true),
  });
  const generate = () =>
    generateClientContract(
      Brick.App({ services: [service], requestLogging: false }),
    );
  expect(generate()).not.toContain("export type BrickSchema_");
  const large = Schema.Struct(
    Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`field${i}`, Schema.String]),
    ),
  );
  service.action({
    name: "large",
    input: large,
    output: large,
    execute: () => Effect.succeed({}) as never,
  });
  const before = generate().match(/export type (BrickSchema_\w+)/g);
  service.action({
    name: "unrelated",
    output: Schema.Array(Schema.Boolean),
    execute: () => Effect.succeed([]),
  });
  expect(generate().match(/export type (BrickSchema_\w+)/g)).toEqual(before);
});

it("does not share identical reference spellings from different document scopes", () => {
  const service = Brick.Service("scopes");
  const outputs: Record<string, unknown> = {};
  for (const [name, type] of [
    ["text", "string"],
    ["count", "number"],
  ] as const) {
    service.action({
      name,
      output: Schema.String,
      execute: () => Effect.succeed("ok"),
    });
    outputs[`scopes.${name}`] = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `field${i}`,
          { $ref: "#/$defs/Value" },
        ]),
      ),
      required: ["field0"],
      $defs: { Value: { type } },
    };
  }
  const source = generateClientContract(
    withOutputs(
      Brick.App({ services: [service], requestLogging: false }),
      outputs,
    ),
  );
  // An alias is named after its entry in `$defs`.
  expect(source).toContain("export type BrickValue = string;");
  expect(source).toContain("export type BrickValue_2 = number;");
  expect(source).toContain('"field0": BrickValue;');
  expect(source).toContain('"field0": BrickValue_2;');
});

it("types file input fields as Blob, and the client uploads them", async () => {
  const files = Brick.Service("files");
  files.action({
    name: "upload",
    input: Schema.Struct({
      file: Brick.UploadedFile(),
      attachments: Schema.optional(Brick.UploadedFiles({ maxItems: 3 })),
      name: Schema.String,
    }),
    output: Schema.Struct({
      name: Schema.String,
      sizes: Schema.Array(Schema.Number),
    }),
    execute: ({ input }) =>
      Effect.succeed({
        name: input.name,
        sizes: [input.file, ...(input.attachments ?? [])].map(
          (file) => file.size,
        ),
      }),
  });
  const app = Brick.App({ services: [files], requestLogging: false });
  const source = generateClientContract(app);
  expect(source).toContain('"file": Blob;');
  expect(source).toContain('"attachments"?: Array<Blob>;');
  await checkContractTypes(
    source,
    `
import { createBrickClient } from "@brickkit/core/client";
import { contract } from "./contract";
const api = createBrickClient({ baseUrl: "http://localhost", contract });
api.files.upload({ file: new File(["a"], "a.txt"), attachments: [new Blob(["b"])], name: "a" });
// @ts-expect-error A file field takes a Blob, not a string.
api.files.upload({ file: "a.txt", name: "a" });
`,
  );

  const dir = await tempProject("client-upload");
  try {
    await Bun.write(join(dir, "contract.ts"), source);
    const { contract } = await import(join(dir, "contract.ts"));
    let body: unknown;
    const api = createBrickClient<any>({
      baseUrl: "http://localhost",
      contract,
      fetch: (url, init) => {
        body = init?.body;
        return app.handle(new Request(url, init));
      },
    });
    expect(
      await api.files.upload({
        file: new File(["abc"], "a.txt", { type: "text/plain" }),
        attachments: [new Blob(["de"]), new Blob(["f"])],
        name: "a",
      }),
    ).toEqual({ name: "a", sizes: [3, 2, 1] });
    expect(body).toBeInstanceOf(FormData);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  // It runs the TypeScript compiler, which takes about 4 of the default 5 seconds on CI.
}, 30_000);

it("leaves webhooks out of the browser contract and the useService types", () => {
  const service = Brick.Service("billing");
  service.action({ name: "charge", execute: () => Effect.succeed("ok") });
  service.webhook({
    name: "payments",
    replay: false,
    verify: Brick.hmacSignature({ secret: "secret", header: "x-signature" }),
    input: Schema.Struct({ type: Schema.String }),
    execute: () => Effect.void,
  });
  const source = generateClientContract(
    Brick.App({ services: [service], requestLogging: false }),
  );
  expect(source).toContain('"charge"');
  expect(source).not.toContain("payments");
  expect(source).not.toContain("/api/billing/payments");
});
