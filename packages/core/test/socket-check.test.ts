import { describe, expect, it } from "bun:test";
import { socketChecker } from "../src/client/socket-check";

// The browser client checks what a socket sends with `socketChecker`. Each case
// lists values TypeBox's `Check` accepts and rejects for the same schema, as the
// classic suite held it to.
const S = (kind: string, rest: Record<string, unknown> = {}) => ({
  __brick_kind: kind,
  ...rest,
});
const num = S("Number", { type: "number" });
const str = S("String", { type: "string" });

const cases: Record<
  string,
  { schema: unknown; accepts: unknown[]; rejects: unknown[] }
> = {
  "number is finite": {
    schema: num,
    accepts: [0, -1, 1.5],
    rejects: [Number.NaN, Number.POSITIVE_INFINITY, "1", null],
  },
  "number range, exclusive bounds and multipleOf": {
    schema: S("Integer", { exclusiveMinimum: 1, maximum: 10, multipleOf: 2 }),
    accepts: [2, 10],
    rejects: [0, 1, 3, 12, 2.5],
  },
  "string limits and pattern": {
    schema: S("String", { minLength: 2, maxLength: 4, pattern: "^a" }),
    accepts: ["ab", "abcd"],
    rejects: ["a", "abcde", "ba", 1],
  },
  "a string with a format, which the browser cannot check": {
    schema: S("String", { format: "uuid" }),
    accepts: [],
    rejects: ["6f1d2a4e-3b1c-4d5e-8f90-a1b2c3d4e5f6"],
  },
  never: { schema: S("Never"), accepts: [], rejects: [null, 0, "", {}] },
  "literal boolean": {
    schema: S("Literal", { const: true }),
    accepts: [true],
    rejects: [false, "true", 1],
  },
  "union of literals and null": {
    schema: S("Union", {
      anyOf: [
        S("Literal", { const: "a" }),
        S("Literal", { const: 1 }),
        S("Null"),
      ],
    }),
    accepts: ["a", 1, null],
    rejects: ["b", 2, undefined],
  },
  "array limits and unique items, whatever the key order": {
    schema: S("Array", {
      items: S("Object", { properties: { a: num, b: num }, required: [] }),
      minItems: 1,
      maxItems: 2,
      uniqueItems: true,
    }),
    accepts: [[{ a: 1 }], [{ a: 1 }, { a: 2 }]],
    rejects: [
      [],
      [{ a: 1 }, { a: 2 }, { a: 3 }],
      [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ],
    ],
  },
  "array contains, counted": {
    schema: S("Array", {
      items: S("Union", { anyOf: [num, str] }),
      contains: str,
      minContains: 1,
      maxContains: 1,
    }),
    accepts: [["a"], [1, "a"]],
    rejects: [[], [1], ["a", "b"]],
  },
  "tuple and empty tuple": {
    schema: S("Tuple", {
      items: [str, S("Boolean")],
      minItems: 2,
      maxItems: 2,
    }),
    accepts: [["a", true]],
    rejects: [["a"], ["a", true, 1], [true, "a"]],
  },
  "empty tuple": {
    schema: S("Tuple", { minItems: 0, maxItems: 0 }),
    accepts: [[]],
    rejects: [[1]],
  },
  "object with an optional key, open": {
    schema: S("Object", { properties: { a: num, b: str }, required: ["a"] }),
    accepts: [{ a: 1 }, { a: 1, b: "x" }, { a: 1, b: undefined, c: true }],
    rejects: [{}, { a: "1" }, { a: 1, b: 2 }, [], null],
  },
  "closed object": {
    schema: S("Object", {
      properties: { a: num },
      required: ["a"],
      additionalProperties: false,
    }),
    accepts: [{ a: 1 }],
    rejects: [{ a: 1, b: "x" }],
  },
  "object with a typed rest and property limits": {
    schema: S("Object", {
      properties: { a: num },
      required: ["a"],
      additionalProperties: str,
      maxProperties: 2,
    }),
    accepts: [{ a: 1 }, { a: 1, b: "x" }],
    rejects: [
      { a: 1, b: 2 },
      { a: 1, b: "x", c: "y" },
    ],
  },
  "closed record": {
    schema: S("Record", {
      patternProperties: { "^a": num },
      additionalProperties: false,
      minProperties: 1,
    }),
    accepts: [{ a: 1, ab: 2 }],
    rejects: [{}, { a: "1" }, { b: 1 }],
  },
  "record with a typed rest": {
    schema: S("Record", {
      patternProperties: { "^a": num },
      additionalProperties: str,
    }),
    accepts: [{ a: 1, b: "x" }],
    rejects: [{ a: 1, b: 2 }],
  },
  "intersect, closed": {
    schema: S("Intersect", {
      allOf: [
        S("Object", { properties: { a: num }, required: ["a"] }),
        S("Object", { properties: { b: str }, required: [] }),
      ],
      unevaluatedProperties: false,
    }),
    accepts: [{ a: 1 }, { a: 1, b: "x" }],
    rejects: [{ a: 1, c: true }, { b: "x" }],
  },
  "recursive, by $id": {
    schema: S("Object", {
      $id: "Node",
      properties: { value: str, next: S("This", { $ref: "Node" }) },
      required: ["value"],
    }),
    accepts: [{ value: "a", next: { value: "b", next: { value: "c" } } }],
    rejects: [
      { value: "a", next: { value: 3 } },
      { value: "a", next: {} },
    ],
  },
};

describe("socketChecker", () => {
  for (const [name, { schema, accepts, rejects }] of Object.entries(cases))
    it(name, () => {
      const check = socketChecker(schema);
      for (const value of accepts)
        expect({ value, valid: check(value) }).toEqual({ value, valid: true });
      for (const value of rejects)
        expect({ value, valid: check(value) }).toEqual({ value, valid: false });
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
    const check = socketChecker(
      S("Object", { properties: { a: S("Date") }, required: ["a"] }),
    );
    expect(() => check({ a: 1 })).toThrow("Unknown type");
  });

  it("fails a reference nothing defines", () => {
    const check = socketChecker(S("This", { $ref: "Missing" }));
    expect(() => check(1)).toThrow("Unable to dereference");
  });
});
