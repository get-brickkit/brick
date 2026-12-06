import { beforeEach, describe, expect, it } from "bun:test";
import {
  brick,
  crud,
  defineDatabase,
  defineService,
  resetGlobalRegistry,
} from "@brickkit/effect";
import { Effect, Schema as S } from "effect";
// The Effect package builds its tables with drizzle 1.0.
import {
  integer,
  sqliteTable,
  text,
} from "../../effect/node_modules/drizzle-orm/sqlite-core";
import { generateClientContract } from "../src/client-contract";

beforeEach(resetGlobalRegistry);

/** An app file also types `useService` from `@brickkit/effect`; leave that footer out. */
const withoutServerTypes = (source: string) =>
  source.replace(
    /\/\/ An augmented[^\n]*\nimport type \{\} from "@brickkit\/effect";\n\ndeclare module "@brickkit\/effect" \{[^}]*\{\}\n\}\n/,
    "",
  );

/** The contract of one action whose input is `schema`. */
function contractOf(schema: any) {
  const service = defineService("probe");
  service.action({
    name: "go",
    input: schema,
    execute: () => Effect.succeed(null as never),
  });
  return withoutServerTypes(
    generateClientContract(
      brick({ services: [service], requestLogging: false }),
    ),
  );
}

/**
 * The type the client has for `schema` as an action's input. A shape that is
 * big enough is shared under a name made from its content, so those are
 * written out again.
 */
function clientType(schema: any): string {
  const source = contractOf(schema);
  const aliases = new Map(
    [...source.matchAll(/^export type (BrickSchema_\w+) = (.*);$/gm)].map(
      (match) => [match[1]!, match[2]!],
    ),
  );
  const line = source
    .split("\n")
    .find((line) => line.includes('"go": BrickClientAction<'))!;
  const input = line.slice(
    line.indexOf("BrickClientAction<") + "BrickClientAction<".length,
    line.lastIndexOf(", unknown, {}>;"),
  );
  return input.replace(/BrickSchema_\w+/g, (name) => aliases.get(name)!);
}

/** The types part of a contract, without the metadata and the footer. */
const typesOf = (source: string) => source.split("export const contract")[0];

const nullable = (schema: any) => S.NullOr(schema);

const cases: [string, any, string][] = [
  [
    "an optional string, number and boolean",
    S.Struct({
      a: S.optional(S.String),
      b: S.optional(S.Number),
      c: S.optional(S.Boolean),
    }),
    '{ "a"?: string; "b"?: number; "c"?: boolean; }',
  ],
  [
    "an optionalKey",
    S.Struct({ a: S.optionalKey(S.String) }),
    '{ "a"?: string; }',
  ],
  [
    "a nullable field",
    S.Struct({ a: nullable(S.String) }),
    '{ "a": (string | null); }',
  ],
  [
    "an optional nullable field",
    S.Struct({ a: S.optional(nullable(S.String)) }),
    '{ "a"?: (string | null); }',
  ],
  [
    "an optionalKey nullable field",
    S.Struct({ a: S.optionalKey(nullable(S.String)) }),
    '{ "a"?: (string | null); }',
  ],
  [
    "an enum and a literal",
    S.Struct({
      a: S.Literals(["A", "B"]),
      b: S.Literal("A"),
      c: S.Literals([1, 2]),
      d: S.Literal(true),
    }),
    '{ "a": ("A" | "B"); "b": "A"; "c": (1 | 2); "d": true; }',
  ],
  [
    "an optional enum and an optional literal",
    S.Struct({
      a: S.optional(S.Literals(["A", "B"])),
      b: S.optional(S.Literal("A")),
    }),
    '{ "a"?: ("A" | "B"); "b"?: "A"; }',
  ],
  [
    "a nullable enum",
    S.Struct({ a: nullable(S.Literals(["A", "B"])) }),
    '{ "a": (("A" | "B") | null); }',
  ],
  [
    "nested objects, optional and required",
    S.Struct({
      a: S.Struct({ b: S.optional(S.String), c: S.Number }),
      d: S.optional(S.Struct({ e: S.optional(S.Boolean) })),
      f: nullable(S.Struct({ g: S.String })),
    }),
    '{ "a": { "b"?: string; "c": number; }; "d"?: { "e"?: boolean; }; "f": ({ "g": string; } | null); }',
  ],
  [
    "arrays",
    S.Struct({
      a: S.Array(S.String),
      b: S.Array(S.Struct({ c: S.optional(S.Number) })),
      d: S.optional(S.Array(S.Number)),
      e: S.Array(nullable(S.String)),
    }),
    '{ "a": Array<string>; "b": Array<{ "c"?: number; }>; "d"?: Array<number>; "e": Array<(string | null)>; }',
  ],
  [
    "records",
    S.Struct({
      a: S.Record(S.String, S.Number),
      b: S.optional(S.Record(S.String, S.Struct({ c: S.optional(S.String) }))),
    }),
    '{ "a": { [key: string]: number }; "b"?: { [key: string]: { "c"?: string; } }; }',
  ],
  [
    "unions",
    S.Struct({
      a: S.Union([S.Number, S.Boolean, S.String]),
      b: S.optional(S.Union([S.Number, S.Boolean, S.String])),
      c: S.Union([
        S.Struct({ kind: S.Literal("x"), x: S.String }),
        S.Struct({ kind: S.Literal("y"), y: S.optional(S.Number) }),
      ]),
    }),
    '{ "a": (number | boolean | string); "b"?: (number | boolean | string); "c": ({ "kind": "x"; "x": string; } | { "kind": "y"; "y"?: number; }); }',
  ],
  [
    "numbers and integers",
    S.Struct({
      a: S.Int,
      b: S.optional(S.Int.check(S.isBetween({ minimum: 1, maximum: 10 }))),
      c: S.Number.check(S.isGreaterThanOrEqualTo(0)),
    }),
    '{ "a": number; "b"?: number; "c": number; }',
  ],
  [
    "string formats and patterns",
    S.Struct({
      a: S.String.check(S.isUUID()),
      b: S.String.check(S.isPattern(/^[a-z]+$/)),
      c: S.optional(S.String.check(S.isBetweenLength(1, 5))),
    }),
    '{ "a": string; "b": string; "c"?: string; }',
  ],
  [
    "unknown and any",
    S.Struct({
      a: S.Unknown,
      b: S.optional(S.Unknown),
      c: S.Any,
      d: S.optional(S.Any),
    }),
    '{ "a": unknown; "b"?: unknown; "c": unknown; "d"?: unknown; }',
  ],
  [
    "a record and an array of unknown",
    S.Struct({
      a: S.Record(S.String, S.Unknown),
      b: S.Array(S.Unknown),
      d: S.optional(S.Record(S.String, S.Unknown)),
    }),
    '{ "a": { [key: string]: unknown }; "b": Array<unknown>; "d"?: { [key: string]: unknown }; }',
  ],
  [
    "a tuple",
    S.Struct({ a: S.Tuple([S.String, S.Number]) }),
    '{ "a": [string, number]; }',
  ],
];

describe("the client types of an Effect app", () => {
  for (const [name, schema, expected] of cases)
    it(`are as written for ${name}`, () => {
      expect(clientType(schema)).toBe(expected);
    });

  for (const [name, schema] of [
    ["Schema.Json", S.Json],
    ["Schema.MutableJson", S.MutableJson],
  ] as const)
    it(`type ${name} as a recursive JSON value`, () => {
      const source = contractOf(S.Struct({ a: S.optional(schema) }));
      expect(source).toContain(
        "export type BrickJson = (null | boolean | number | string | Array<BrickJson> | { [key: string]: BrickJson });",
      );
      expect(clientType(S.Struct({ a: S.optional(schema) }))).toBe(
        '{ "a"?: BrickJson; }',
      );
    });

  it("leave out the null of an optional field, and keep that of a nullable one", () => {
    expect(
      clientType(
        S.Struct({
          a: S.optional(S.String),
          b: S.optionalKey(S.NullOr(S.String)),
          c: S.optional(S.NullOr(S.String)),
          d: S.NullOr(S.String),
        }),
      ),
    ).toBe(
      '{ "a"?: string; "b"?: (string | null); "c"?: (string | null); "d": (string | null); }',
    );
  });

  it("keep the keys of an object with a rest type, and import the module the footer augments", () => {
    expect(
      clientType(
        S.StructWithRest(S.Struct({ a: S.String }), [
          S.Record(S.String, S.Unknown),
        ]),
      ),
    ).toBe('({ "a": string; } & { [key: string]: unknown })');
    expect(
      clientType(
        S.StructWithRest(S.Struct({ a: S.String }), [
          S.Record(S.String, S.Number),
        ]),
      ),
    ).toContain('{ "a": string; } & { [key: string]: number }');
    const source = generateClientContract(
      brick({ services: [defineService("probe")], requestLogging: false }),
    );
    expect(source).toContain(
      'import type {} from "@brickkit/effect";\n\ndeclare module "@brickkit/effect"',
    );
  });

  it("type the output of a socket", () => {
    const chat = defineService("chat");
    chat.socket({
      name: "live",
      input: { say: S.Struct({ text: S.optional(S.String) }) },
      output: { said: S.Struct({ text: S.optional(S.String) }) },
      handlers: { say: () => Effect.void },
    } as any);
    expect(
      generateClientContract(brick({ services: [chat], requestLogging: false }))
        .split("\n")
        .find((line) => line.includes('"live": BrickClientSocket<')),
    ).toBe(
      '  "live": BrickClientSocket<{ "say": { "text"?: string; } }, { "said": { "text"?: string; } }, {}>;',
    );
  });

  it("type the rows of a CRUD resource", async () => {
    const leads = sqliteTable("leads", {
      id: integer("id").primaryKey({ autoIncrement: true }),
      name: text("name").notNull(),
      email: text("email"),
      rank: integer("rank").notNull().default(0),
      secret: text("secret"),
    });
    const probe = defineService("probe", {
      database: defineDatabase({ tables: { leads }, sqlite: ":memory:" }),
    });
    crud(probe, {
      name: "lead",
      table: leads,
      access: "public",
      operations: { bulkCreate: true, bulkUpdate: true },
      fields: {
        id: { read: true },
        name: { read: true, create: true, update: true },
        email: { read: true, create: true, update: true },
        rank: { read: true, create: true },
        secret: {
          read: true,
          create: true,
          scrub: () => Effect.succeed("hidden"),
        },
        owner: {
          read: true,
          schema: S.String,
          resolve: ({ rows }: any) => Effect.succeed(rows.map(() => "o")),
        },
        extra: {
          read: true,
          schema: S.Json,
          resolve: ({ rows }: any) => Effect.succeed(rows.map(() => null)),
        },
      },
    } as any);
    const actual = withoutServerTypes(
      generateClientContract(
        brick({ services: [probe], requestLogging: false }),
      ),
    );
    // Required columns, a nullable one, a scrubbed one and an optional `include` relation.
    expect(actual).toContain('"name": string; "email": (string | null);');
    expect(actual).toContain('"owner"?: string;');
    expect(actual).toContain(
      "type BrickJson = (null | boolean | number | string | Array<BrickJson>",
    );
    // The rows, a path `id` and every action's output, as recorded.
    const golden = new URL(
      "fixtures/client-contract-crud.txt",
      import.meta.url,
    );
    if (process.env.UPDATE_GOLDEN)
      await Bun.write(golden, typesOf(actual)!.trimEnd() + "\n");
    expect(typesOf(actual)!.trimEnd()).toBe(
      (await Bun.file(golden).text()).trimEnd(),
    );
  });

  it("type a socket payload that keeps the extra keys it receives as closed", () => {
    const chat = defineService("chat");
    const open = S.StructWithRest(S.Struct({ doctype: S.optional(S.String) }), [
      S.Record(S.String, S.Unknown),
    ]);
    chat.socket({
      name: "live",
      input: {},
      output: { refetch: open },
      handlers: {},
    } as any);
    const actual = withoutServerTypes(
      generateClientContract(
        brick({ services: [chat], requestLogging: false }),
      ),
    );
    expect(actual).not.toContain("[key: string]");
    expect(typesOf(actual)).toContain(
      '"live": BrickClientSocket<{  }, { "refetch": { "doctype"?: string; } }, {}>;',
    );
    // Only the type is closed: the browser still checks a frame against the open schema.
    const metadata = JSON.parse(
      JSON.parse(actual.match(/JSON\.parse\((".*")\);/)![1]!),
    );
    expect(metadata.chat.live.output.refetch.allOf).toBeDefined();
  });

  it("write only the @brickkit/core/client footer for a client-only file", () => {
    const app = brick({
      services: [defineService("probe")],
      requestLogging: false,
    });
    const source = generateClientContract(app, { serverTypes: false });
    expect(source).toBe(withoutServerTypes(generateClientContract(app)));
    expect(source).not.toContain("@brickkit/effect");
    expect(source).toContain('declare module "@brickkit/core/client"');
  });
});
