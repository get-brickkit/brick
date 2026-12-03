import { beforeEach, describe, expect, it } from "bun:test";
import {
  brick as coreBrick,
  defineDatabase as coreDatabase,
  defineService as coreService,
  integer as coreInteger,
  resetGlobalRegistry as resetCore,
  sqliteTable as coreSqliteTable,
  syncSchema,
  text as coreText,
  t,
} from "@brickkit/core";
import {
  brick as effectBrick,
  crud as effectCrud,
  defineDatabase as effectDatabase,
  defineService as effectService,
  resetGlobalRegistry as resetEffect,
} from "@brickkit/effect";
import { Effect, Schema as S } from "effect";
import { crud as coreCrud } from "../../crud/src";
// The Effect package builds its tables with drizzle 1.0, core with 0.45: each takes its own.
import {
  integer as effectInteger,
  sqliteTable as effectSqliteTable,
  text as effectText,
} from "../../effect/node_modules/drizzle-orm/sqlite-core";
import { generateClientContract } from "../src/client-contract";

beforeEach(() => {
  resetCore();
  resetEffect();
});

/** The client of one action whose input and output are `schema`, from the core app and from the Effect app. */
function clients(core: any, effect: any) {
  const classic = coreService("probe");
  classic.action({
    name: "go",
    input: core,
    output: core,
    execute: () => null,
  });
  const modern = effectService("probe");
  modern.action({
    name: "go",
    input: effect,
    output: effect,
    execute: () => Effect.succeed(null as never),
  });
  return {
    classic: generateClientContract(
      coreBrick({ services: [classic], requestLogging: false }),
    ),
    modern: effectContract(
      effectBrick({ services: [modern], requestLogging: false }),
    ),
  };
}

/** Only an Effect app also types `useService` from `@brickkit/effect`; leave that footer out. */
const effectContract = (app: Parameters<typeof generateClientContract>[0]) =>
  generateClientContract(app).replace(
    /\/\/ An augmented[^\n]*\nimport type \{\} from "@brickkit\/effect";\n\ndeclare module "@brickkit\/effect" \{[^}]*\{\}\n\}\n/,
    "",
  );

const object = (fields: Record<string, any>) => t.Object(fields);
const nullable = (schema: any) => t.Union([schema, t.Null()]);

/** The same schema in TypeBox and in `effect/Schema`. */
const cases: [string, any, any][] = [
  [
    "an optional string, number and boolean",
    object({
      a: t.Optional(t.String()),
      b: t.Optional(t.Number()),
      c: t.Optional(t.Boolean()),
    }),
    S.Struct({
      a: S.optional(S.String),
      b: S.optional(S.Number),
      c: S.optional(S.Boolean),
    }),
  ],
  [
    "an optionalKey",
    object({ a: t.Optional(t.String()) }),
    S.Struct({ a: S.optionalKey(S.String) }),
  ],
  [
    "a nullable field",
    object({ a: nullable(t.String()) }),
    S.Struct({ a: S.NullOr(S.String) }),
  ],
  [
    "an optional nullable field",
    object({ a: t.Optional(nullable(t.String())) }),
    S.Struct({ a: S.optional(S.NullOr(S.String)) }),
  ],
  [
    "an optionalKey nullable field",
    object({ a: t.Optional(nullable(t.String())) }),
    S.Struct({ a: S.optionalKey(S.NullOr(S.String)) }),
  ],
  [
    "an enum and a literal",
    object({
      a: t.Union([t.Literal("A"), t.Literal("B")]),
      b: t.Literal("A"),
      c: t.Union([t.Literal(1), t.Literal(2)]),
      d: t.Literal(true),
    }),
    S.Struct({
      a: S.Literals(["A", "B"]),
      b: S.Literal("A"),
      c: S.Literals([1, 2]),
      d: S.Literal(true),
    }),
  ],
  [
    "an optional enum and an optional literal",
    object({
      a: t.Optional(t.Union([t.Literal("A"), t.Literal("B")])),
      b: t.Optional(t.Literal("A")),
    }),
    S.Struct({
      a: S.optional(S.Literals(["A", "B"])),
      b: S.optional(S.Literal("A")),
    }),
  ],
  [
    "a nullable enum",
    object({ a: nullable(t.Union([t.Literal("A"), t.Literal("B")])) }),
    S.Struct({ a: S.NullOr(S.Literals(["A", "B"])) }),
  ],
  [
    "nested objects, optional and required",
    object({
      a: object({ b: t.Optional(t.String()), c: t.Number() }),
      d: t.Optional(object({ e: t.Optional(t.Boolean()) })),
      f: nullable(object({ g: t.String() })),
    }),
    S.Struct({
      a: S.Struct({ b: S.optional(S.String), c: S.Number }),
      d: S.optional(S.Struct({ e: S.optional(S.Boolean) })),
      f: S.NullOr(S.Struct({ g: S.String })),
    }),
  ],
  [
    "arrays",
    object({
      a: t.Array(t.String()),
      b: t.Array(object({ c: t.Optional(t.Number()) })),
      d: t.Optional(t.Array(t.Number())),
      e: t.Array(nullable(t.String())),
    }),
    S.Struct({
      a: S.Array(S.String),
      b: S.Array(S.Struct({ c: S.optional(S.Number) })),
      d: S.optional(S.Array(S.Number)),
      e: S.Array(S.NullOr(S.String)),
    }),
  ],
  [
    "records",
    object({
      a: t.Record(t.String(), t.Number()),
      b: t.Optional(
        t.Record(t.String(), object({ c: t.Optional(t.String()) })),
      ),
    }),
    S.Struct({
      a: S.Record(S.String, S.Number),
      b: S.optional(S.Record(S.String, S.Struct({ c: S.optional(S.String) }))),
    }),
  ],
  [
    "unions",
    object({
      a: t.Union([t.Number(), t.Boolean(), t.String()]),
      b: t.Optional(t.Union([t.Number(), t.Boolean(), t.String()])),
      c: t.Union([
        object({ kind: t.Literal("x"), x: t.String() }),
        object({ kind: t.Literal("y"), y: t.Optional(t.Number()) }),
      ]),
    }),
    S.Struct({
      a: S.Union([S.Number, S.Boolean, S.String]),
      b: S.optional(S.Union([S.Number, S.Boolean, S.String])),
      c: S.Union([
        S.Struct({ kind: S.Literal("x"), x: S.String }),
        S.Struct({ kind: S.Literal("y"), y: S.optional(S.Number) }),
      ]),
    }),
  ],
  [
    "numbers and integers",
    object({
      a: t.Integer(),
      b: t.Optional(t.Integer({ minimum: 1, maximum: 10 })),
      c: t.Number({ minimum: 0 }),
    }),
    S.Struct({
      a: S.Int,
      b: S.optional(S.Int.check(S.isBetween({ minimum: 1, maximum: 10 }))),
      c: S.Number.check(S.isGreaterThanOrEqualTo(0)),
    }),
  ],
  [
    "string formats and patterns",
    object({
      a: t.String({ format: "uuid" }),
      b: t.String({ pattern: "^[a-z]+$" }),
      c: t.Optional(t.String({ minLength: 1, maxLength: 5 })),
    }),
    S.Struct({
      a: S.String.check(S.isUUID()),
      b: S.String.check(S.isPattern(/^[a-z]+$/)),
      c: S.optional(S.String.check(S.isBetweenLength(1, 5))),
    }),
  ],
  [
    "unknown and any",
    object({
      a: t.Unknown(),
      b: t.Optional(t.Unknown()),
      c: t.Any(),
      d: t.Optional(t.Any()),
    }),
    S.Struct({
      a: S.Unknown,
      b: S.optional(S.Unknown),
      c: S.Any,
      d: S.optional(S.Any),
    }),
  ],
];

cases.push(
  [
    "a record and an array of unknown",
    object({
      a: t.Record(t.String(), t.Unknown()),
      b: t.Array(t.Unknown()),
      d: t.Optional(t.Record(t.String(), t.Unknown())),
    }),
    S.Struct({
      a: S.Record(S.String, S.Unknown),
      b: S.Array(S.Unknown),
      d: S.optional(S.Record(S.String, S.Unknown)),
    }),
  ],
  [
    "a tuple and a non-empty array",
    object({
      a: t.Tuple([t.String(), t.Number()]),
    }),
    S.Struct({ a: S.Tuple([S.String, S.Number]) }),
  ],
);

/**
 * Core names a recursive alias `BrickT<n>` and the Effect contract names it after the
 * schema's identifier (`BrickJson`), so only the names are made equal, by the order
 * they first appear in.
 */
const alias = (source: string) => {
  const names: string[] = [];
  return source.replace(/\bBrick(?:T\d+|Json)(?:_\d+)?\b/g, (name) => {
    if (!names.includes(name)) names.push(name);
    return `BrickAlias${names.indexOf(name)}`;
  });
};

describe("the client types of an Effect app, against core", () => {
  for (const [name, core, effect] of cases)
    it(`match for ${name}`, () => {
      const { classic, modern } = clients(core, effect);
      expect(modern).toBe(classic);
    });

  for (const [name, effect] of [
    ["Schema.Json", S.Json],
    ["Schema.MutableJson", S.MutableJson],
  ] as const)
    it(`type ${name} as a recursive JSON value, as core's t.Json() does`, () => {
      const { classic, modern } = clients(
        object({ a: t.Optional(t.Json()) }),
        S.Struct({ a: S.optional(effect) }),
      );
      expect(classic).toContain(
        "(null | boolean | number | string | Array<BrickT",
      );
      expect(alias(modern)).toBe(alias(classic));
    });

  it("leave out the null of an optional field, and keep that of a nullable one", () => {
    const { modern } = clients(
      undefined,
      S.Struct({
        a: S.optional(S.String),
        b: S.optionalKey(S.NullOr(S.String)),
        c: S.optional(S.NullOr(S.String)),
        d: S.NullOr(S.String),
      }),
    );
    expect(modern).toContain(
      '{ "a"?: string; "b"?: (string | null); "c"?: (string | null); "d": (string | null); }',
    );
  });

  it("keep the keys of an object with a rest type, and import the module the footer augments", () => {
    const { modern } = clients(
      undefined,
      S.StructWithRest(S.Struct({ a: S.String }), [
        S.Record(S.String, S.Unknown),
      ]),
    );
    expect(modern).toContain('({ "a": string; } & { [key: string]: unknown })');
    const source = generateClientContract(
      effectBrick({
        services: [effectService("probe")],
        requestLogging: false,
      }),
    );
    expect(source).toContain(
      'import type {} from "@brickkit/effect";\n\ndeclare module "@brickkit/effect"',
    );
  });

  it("leave a core intersection closed", () => {
    const { classic } = clients(
      t.Intersect([object({ a: t.String() }), object({ b: t.Number() })]),
      S.Struct({ a: S.String, b: S.Number }),
    );
    expect(classic).toContain('({ "a": string; } & { "b": number; })');
    expect(classic).not.toContain("[key: string]");
  });

  it("match for the output of a socket", () => {
    const classic = coreService("chat");
    classic.socket({
      name: "live",
      input: { say: t.Object({ text: t.Optional(t.String()) }) },
      output: { said: t.Object({ text: t.Optional(t.String()) }) },
      handlers: { say: () => undefined },
    } as any);
    const modern = effectService("chat");
    modern.socket({
      name: "live",
      input: { say: S.Struct({ text: S.optional(S.String) }) },
      output: { said: S.Struct({ text: S.optional(S.String) }) },
      handlers: { say: () => Effect.void },
    } as any);
    expect(
      generateClientContract(
        effectBrick({ services: [modern], requestLogging: false }),
      ).split("\n")[3],
    ).toBe(
      generateClientContract(
        coreBrick({ services: [classic], requestLogging: false }),
      ).split("\n")[3],
    );
  });

  it("match for the rows of a CRUD resource", () => {
    const fields = {
      id: { read: true },
      name: { read: true, create: true, update: true },
      email: { read: true, create: true, update: true },
      rank: { read: true, create: true },
      secret: { read: true, create: true, scrub: () => "hidden" },
    };
    const classicTable = coreSqliteTable("leads", {
      id: coreInteger("id").primaryKey({ autoIncrement: true }),
      name: coreText("name").notNull(),
      email: coreText("email"),
      rank: coreInteger("rank").notNull().default(0),
      secret: coreText("secret"),
    });
    const classicDatabase = coreDatabase({ tables: [classicTable] });
    syncSchema([classicTable], classicDatabase.getDb());
    const classic = coreService("probe", { database: classicDatabase });
    classic
      .resource({ name: "lead", table: classicTable, id: classicTable.id })
      .use(
        coreCrud({
          access: "public",
          operations: { bulkCreate: true, bulkUpdate: true },
          fields: {
            ...fields,
            owner: {
              read: true,
              schema: t.String(),
              resolve: ({ rows }: any) => rows.map(() => "o"),
            },
            extra: {
              read: true,
              schema: t.Json(),
              resolve: ({ rows }: any) => rows.map(() => null),
            },
          } as any,
        }),
      );
    const modernTable = effectSqliteTable("leads", {
      id: effectInteger("id").primaryKey({ autoIncrement: true }),
      name: effectText("name").notNull(),
      email: effectText("email"),
      rank: effectInteger("rank").notNull().default(0),
      secret: effectText("secret"),
    });
    const modern = effectService("probe", {
      database: effectDatabase({
        tables: { leads: modernTable },
        sqlite: ":memory:",
      }),
    });
    effectCrud(modern, {
      name: "lead",
      table: modernTable,
      access: "public",
      operations: { bulkCreate: true, bulkUpdate: true },
      fields: {
        ...fields,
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
    const expected = generateClientContract(
      coreBrick({ services: [classic], requestLogging: false }),
    );
    const actual = effectContract(
      effectBrick({ services: [modern], requestLogging: false }),
    );
    // Required columns, a nullable one, a scrubbed one and an optional `include` relation.
    expect(actual).toContain('"name": string; "email": (string | null);');
    expect(actual).toContain('"owner"?: string;');
    // The rows, a path `id` and every action's output match. A one-key `include` is still
    // parenthesised, the same type as core's.
    // A JSON field is core's recursive alias, under the name of the schema's identifier.
    expect(alias(actual.replaceAll('Array<("owner")>', 'Array<"owner">'))).toBe(
      alias(expected),
    );
    expect(actual).toContain(
      "type BrickJson = (null | boolean | number | string | Array<BrickJson>",
    );
  });

  it("match for a socket payload that keeps the extra keys it receives", () => {
    const classic = coreService("chat");
    classic.socket({
      name: "live",
      input: {},
      output: { refetch: t.Object({ doctype: t.Optional(t.String()) }) },
      handlers: {},
    } as any);
    const modern = effectService("chat");
    const open = S.StructWithRest(S.Struct({ doctype: S.optional(S.String) }), [
      S.Record(S.String, S.Unknown),
    ]);
    modern.socket({
      name: "live",
      input: {},
      output: { refetch: open },
      handlers: {},
    } as any);
    const actual = effectContract(
      effectBrick({ services: [modern], requestLogging: false }),
    );
    expect(actual).not.toContain("[key: string]");
    const types = (source: string) => source.split("export const contract")[0];
    expect(types(actual)).toBe(
      types(
        generateClientContract(
          coreBrick({ services: [classic], requestLogging: false }),
        ),
      ),
    );
    // Only the type is closed: the browser still checks a frame against the open schema.
    const metadata = JSON.parse(
      JSON.parse(actual.match(/JSON\.parse\((".*")\);/)![1]!),
    );
    expect(metadata.chat.live.output.refetch.allOf).toBeDefined();
  });

  it("write core's footer for a client-only file, and keep a typed rest", () => {
    const classic = coreService("probe");
    const modern = effectService("probe");
    const app = (service: any, brick: any) =>
      brick({ services: [service], requestLogging: false });
    expect(
      generateClientContract(app(modern, effectBrick), {
        serverTypes: false,
      }),
    ).toBe(generateClientContract(app(classic, coreBrick)));
    const { modern: typed } = clients(
      undefined,
      S.StructWithRest(S.Struct({ a: S.String }), [
        S.Record(S.String, S.Number),
      ]),
    );
    expect(typed).toContain('{ "a": string; } & { [key: string]: number }');
  });
});
