import { describe, expect, it } from "bun:test";
import { Kind, type TSchema } from "@sinclair/typebox";
import { Check } from "@sinclair/typebox/value";
import { t } from "../src";
import { socketChecker } from "../src/client/socket-check";
import { serializeSocketSchema } from "../src/socket-schema";

// The browser client checks what a socket sends with `socketChecker`, which has
// no schema library. TypeBox, which a core server builds the schemas with, is
// its reference: both must give every value the same verdict.

/** What the client used to do with a contract schema: give each node its TypeBox kind back. */
function restore(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(restore);
  if (!node || typeof node !== "object") return node;
  const kind = (node as { __brick_kind?: string }).__brick_kind;
  const copy = Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== "__brick_kind")
      .map(([key, child]) => [key, restore(child)]),
  );
  if (kind) Object.defineProperty(copy, Kind, { value: kind });
  return copy;
}

const values: unknown[] = [
  null,
  true,
  false,
  0,
  1,
  -1,
  2,
  3,
  1.5,
  10,
  100,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "",
  "a",
  "abc",
  "abcdef",
  "ABC",
  "2020-01-01",
  [],
  [1],
  [1, 1],
  [1, "a"],
  ["a", true],
  ["a", "b"],
  [{ a: 1 }, { a: 1 }],
  [[1], [1]],
  [
    { a: 1, b: 2 },
    { b: 2, a: 1 },
  ],
  [null, null],
  {},
  { a: 1 },
  { a: "x" },
  { a: 1, b: "x" },
  { a: 1, b: 2 },
  { a: 1, b: undefined },
  { a: undefined },
  { b: "x" },
  { name: "n", age: 3 },
  { name: "n", extra: true },
  { "1": "x", "2": "y" },
  { x: { y: { z: 1 } } },
  { value: "a", next: { value: "b", next: { value: "c" } } },
  { value: "a", next: { value: 3 } },
  { data: { a: [1, { b: null }] } },
  { children: [{ children: [] }] },
  { children: [{}] },
  [[], [[]], [[[]]]],
];

const cases: Record<string, TSchema> = {
  string: t.String(),
  "string limits": t.String({ minLength: 2, maxLength: 4 }),
  "string pattern": t.String({ pattern: "^a" }),
  number: t.Number(),
  "number range": t.Number({ minimum: 1, maximum: 10 }),
  "number exclusive": t.Number({ exclusiveMinimum: 1, exclusiveMaximum: 10 }),
  integer: t.Integer(),
  "integer multiple": t.Integer({ minimum: 0, multipleOf: 2 }),
  boolean: t.Boolean(),
  null: t.Null(),
  never: t.Never(),
  "literal string": t.Literal("a"),
  "literal number": t.Literal(1),
  "literal boolean": t.Literal(true),
  union: t.Union([t.String(), t.Number()]),
  "union of literals": t.Union([t.Literal("a"), t.Literal(1), t.Null()]),
  array: t.Array(t.Number()),
  "array limits": t.Array(t.Json(), { minItems: 1, maxItems: 2 }),
  "array unique": t.Array(t.Json(), { uniqueItems: true }),
  "array of objects unique": t.Array(t.Object({ a: t.Number() }), {
    uniqueItems: true,
  }),
  "array contains": t.Array(t.Union([t.Number(), t.String()]), {
    contains: t.String(),
    minContains: 1,
    maxContains: 1,
  }),
  tuple: t.Tuple([t.String(), t.Boolean()]),
  "empty tuple": t.Tuple([]),
  object: t.Object({ a: t.Number(), b: t.Optional(t.String()) }),
  "empty object": t.Object({}),
  "closed object": t.Object({ a: t.Number() }, { additionalProperties: false }),
  "typed rest": t.Object(
    { a: t.Number() },
    { additionalProperties: t.String() },
  ),
  "object limits": t.Object({}, { minProperties: 1, maxProperties: 2 }),
  "nested object": t.Object({
    x: t.Object({ y: t.Object({ z: t.Number() }) }),
  }),
  record: t.Record(t.String(), t.Number()),
  "record limits": t.Record(t.String(), t.Json(), {
    minProperties: 1,
    maxProperties: 2,
  }),
  "numeric keys": t.Record(t.Number(), t.String()),
  "closed record": t.Record(t.String({ pattern: "^a" }), t.Number(), {
    additionalProperties: false,
  }),
  "record with rest": t.Record(t.String({ pattern: "^a" }), t.Number(), {
    additionalProperties: t.String(),
  }),
  intersect: t.Intersect([
    t.Object({ a: t.Number() }),
    t.Object({ b: t.String() }),
  ]),
  "intersect closed": t.Intersect(
    [t.Object({ a: t.Number() }), t.Object({ b: t.Optional(t.String()) })],
    { unevaluatedProperties: false },
  ),
  "intersect typed rest": t.Intersect([t.Object({ a: t.Number() })], {
    unevaluatedProperties: t.String(),
  }),
  recursive: t.Recursive((self) =>
    t.Object({ value: t.String(), next: t.Optional(self) }),
  ),
  tree: t.Recursive((self) => t.Object({ children: t.Array(self) })),
  json: t.Json(),
  "json in object": t.Object({ data: t.Json() }),
};

describe("socketChecker", () => {
  for (const [name, schema] of Object.entries(cases))
    it(`agrees with TypeBox: ${name}`, () => {
      const contract = JSON.parse(
        JSON.stringify(serializeSocketSchema(schema)),
      );
      const check = socketChecker(contract);
      const reference = restore(contract) as TSchema;
      const accepted: unknown[] = [];
      for (const value of values) {
        // A check that throws counts as a failed one: the client rejects both.
        const expected = (() => {
          try {
            return Check(reference, value);
          } catch {
            return false;
          }
        })();
        expect({ value, valid: check(value) }).toEqual({
          value,
          valid: expected,
        });
        if (expected) accepted.push(value);
      }
      // A case that accepts nothing would agree on everything.
      expect(accepted.length > 0 || name === "never").toBe(true);
    });

  it("refuses a schema that is not a socket schema", () => {
    for (const bad of [
      undefined,
      null,
      "String",
      [],
      {},
      { type: "string" },
      { __brick_kind: "Date" },
    ])
      expect(() => socketChecker(bad)).toThrow(
        "Invalid socket contract schema",
      );
  });

  it("fails a value against a node of an unknown kind", () => {
    const check = socketChecker({
      __brick_kind: "Object",
      properties: { a: { __brick_kind: "Date" } },
      required: ["a"],
    });
    expect(() => check({ a: 1 })).toThrow("Unknown type");
  });

  it("fails a reference nothing defines", () => {
    const check = socketChecker({ __brick_kind: "This", $ref: "Missing" });
    expect(() => check(1)).toThrow("Unable to dereference");
  });
});
