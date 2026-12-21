// Compile-time checks for the schema table of www/content/docs/(docs)/upgrade-from-0-16.mdx.
// `bun run typecheck` fails when a row of that table stops being valid.
import { Schema } from "effect";
import * as Brick from "../src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};

const A = Schema.String;
const B = Schema.Number;

const rows = {
  string: Schema.String,
  minLength: Schema.String.check(Schema.isMinLength(1)),
  pattern: Schema.String.check(Schema.isPattern(/^[a-z]+$/)),
  number: Schema.Number,
  integer: Schema.Int,
  minimum: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  boolean: Schema.Boolean,
  nul: Schema.Null,
  nullable: Schema.NullOr(Schema.String),
  literal: Schema.Literal("rush"),
  literals: Schema.Literals(["a", "b"]),
  union: Schema.Union([A, B]),
  struct: Schema.Struct({ a: Schema.String }),
  optional: Schema.Struct({ a: Schema.optional(Schema.String) }),
  optionalKey: Schema.Struct({ a: Schema.optionalKey(Schema.String) }),
  array: Schema.Array(A),
  record: Schema.Record(Schema.String, A),
  unknown: Schema.Unknown,
  any: Schema.Any,
  described: Schema.String.annotate({ description: "A name" }),
  sensitive: Brick.Sensitive(Schema.String),
};

assert<Equal<typeof rows.literals.Type, "a" | "b">>();
assert<Equal<typeof rows.nullable.Type, string | null>>();
assert<Equal<typeof rows.optional.Type, { readonly a?: string | undefined }>>();
assert<Equal<typeof rows.optionalKey.Type, { readonly a?: string }>>();
assert<Equal<typeof rows.record.Type, { readonly [x: string]: string }>>();
assert<Equal<typeof rows.sensitive.Type, string>>();
assert<Equal<typeof rows.union.Type, string | number>>();
