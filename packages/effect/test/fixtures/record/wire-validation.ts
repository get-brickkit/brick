// Part of the recording script: deleted with it when classic core is.
import { t as coreType } from "@brickkit/core";

const obj = (fields: Record<string, any>, options?: object) =>
  coreType.Object(fields, options);

/** The classic input schema of each case in `wire.test.ts`'s validation table, by name. */
export const validationCases: { name: string; core: any }[] = [
  {
    name: "a missing key: the absent value, then its type",
    core: obj({ a: coreType.String() }),
  },
  {
    name: "a missing key in an array item",
    core: obj({ a: coreType.Array(obj({ c: coreType.Number() })) }),
  },
  {
    name: "the wrong type",
    core: obj({ a: coreType.String(), b: coreType.Boolean() }),
  },
  {
    name: "a number sent as a string",
    core: obj({ a: coreType.Number(), b: coreType.Integer() }),
  },
  {
    name: "an extra key on a strict object",
    core: obj({ a: coreType.String() }, { additionalProperties: false }),
  },
  {
    name: "absent keys, then extra keys, then the other failures",
    core: obj(
      { a: coreType.String(), b: coreType.Number(), c: coreType.String() },
      { additionalProperties: false },
    ),
  },
  {
    name: "an extra key at the root, beside nested objects that are fine",
    core: obj(
      {
        a: coreType.Object({ b: coreType.String() }),
        l: coreType.Array(coreType.Object({ c: coreType.Number() })),
      },
      { additionalProperties: false },
    ),
  },
  {
    name: "an extra key at the root next to a nested failure",
    core: obj(
      { a: coreType.Object({ b: coreType.String() }) },
      { additionalProperties: false },
    ),
  },
  {
    name: "string length",
    core: obj({
      a: coreType.String({ minLength: 3 }),
      b: coreType.String({ maxLength: 1 }),
    }),
  },
  {
    name: "a string pattern",
    core: obj({ a: coreType.String({ pattern: "^a" }) }),
  },
  {
    name: "number bounds",
    core: obj({
      a: coreType.Number({ minimum: 3 }),
      b: coreType.Number({ maximum: 3 }),
      c: coreType.Number({ exclusiveMinimum: 3 }),
      d: coreType.Number({ exclusiveMaximum: 3 }),
      e: coreType.Number({ multipleOf: 5 }),
    }),
  },
  {
    name: "integer bounds",
    core: obj({ a: coreType.Integer({ minimum: 3 }) }),
  },
  {
    name: "a literal and a union of literals",
    core: obj({
      a: coreType.Literal("x"),
      b: coreType.Union([coreType.Literal("x"), coreType.Literal("y")]),
    }),
  },
  {
    name: "a union and a nullable",
    core: obj({
      a: coreType.Union([coreType.String(), coreType.Number()]),
      b: coreType.Union([coreType.String(), coreType.Null()]),
    }),
  },
  {
    name: "array items, length and uniqueness",
    core: obj({
      a: coreType.Array(coreType.String()),
      b: coreType.Array(coreType.String(), { minItems: 2 }),
      c: coreType.Array(coreType.String(), { maxItems: 1 }),
      d: coreType.Array(coreType.String(), { uniqueItems: true }),
      e: coreType.Array(coreType.String()),
    }),
  },
  {
    name: "an optional field of the wrong type, and a nested object",
    core: obj({
      a: coreType.Optional(coreType.String()),
      b: coreType.Optional(obj({ c: coreType.Number() })),
    }),
  },
  {
    name: "a union that nearly matched an object member",
    core: obj({
      a: coreType.Union([obj({ v: coreType.String() }), coreType.Null()]),
    }),
  },
  {
    name: "a union that nearly matched an array member",
    core: obj({
      a: coreType.Union([coreType.Array(coreType.String()), coreType.Null()]),
    }),
  },
  {
    name: "a union of two objects that nearly matched one",
    core: obj({
      a: coreType.Union([
        obj({ k: coreType.Literal("x"), v: coreType.String() }),
        obj({ k: coreType.Literal("y"), v: coreType.String() }),
      ]),
    }),
  },
  {
    name: "a union of three objects that nearly matched one",
    core: obj({
      a: coreType.Union([
        obj({ k: coreType.Literal("x"), v: coreType.String() }),
        obj({ k: coreType.Literal("y"), v: coreType.String() }),
        obj({ k: coreType.Literal("z"), v: coreType.String() }),
      ]),
    }),
  },
  {
    name: "a body that is not an object",
    core: obj({ a: coreType.String() }),
  },
  {
    name: "a query that is missing, not a number, not a boolean and not a list of numbers",
    core: obj({
      a: coreType.Number(),
      b: coreType.Boolean(),
      c: coreType.Array(coreType.Number()),
      d: coreType.String(),
    }),
  },
  {
    name: "a decimal sent to an integer with a minimum",
    core: obj({ a: coreType.Integer({ minimum: 3 }) }),
  },
  {
    name: "a decimal sent to an integer with a maximum",
    core: obj({ a: coreType.Integer({ maximum: 1 }) }),
  },
  {
    name: "a decimal sent to an integer with a multipleOf",
    core: obj({ a: coreType.Integer({ multipleOf: 2 }) }),
  },
  {
    name: "an array too short whose items fail",
    core: obj({ a: coreType.Array(coreType.String(), { minItems: 3 }) }),
  },
  {
    name: "an array too long whose items fail",
    core: obj({ a: coreType.Array(coreType.String(), { maxItems: 1 }) }),
  },
  {
    name: "record keys with a slash and a tilde",
    core: obj({ a: coreType.Record(coreType.String(), coreType.Number()) }),
  },
  {
    name: "a body that is null",
    core: obj({ a: coreType.String(), b: coreType.Number() }),
  },
  {
    name: "an array with a bad item and a duplicate",
    core: obj({
      a: coreType.Array(coreType.String(), {
        minItems: 4,
        uniqueItems: true,
      }),
    }),
  },
  {
    name: "a tuple that is not an array",
    core: obj({ a: coreType.Tuple([coreType.String(), coreType.Number()]) }),
  },
  {
    name: "a tuple that is too long",
    core: obj({ a: coreType.Tuple([coreType.String()]) }),
  },
  {
    name: "a tuple that is too short",
    core: obj({ a: coreType.Tuple([coreType.String(), coreType.Number()]) }),
  },
  {
    name: "array items under a filter that reads them",
    core: obj({ a: coreType.Array(coreType.String(), { minItems: 1 }) }),
  },
];

/** The classic output schema of each output case, by name. */
export const outputCases: Record<string, any> = {
  "a tuple of the wrong length": obj({
    a: coreType.Tuple([coreType.String()]),
  }),
  "array items of the wrong type under a length bound": obj({
    a: coreType.Array(coreType.String(), { maxItems: 1 }),
  }),
};
