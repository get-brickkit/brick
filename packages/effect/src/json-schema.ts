import { Schema, SchemaAST } from "effect";

type Json = Record<string, any>;

/**
 * Marks the string side of a number a path carries (`/orders/:id`). The wire
 * holds the number as text, but a client sends a number, as core's `t.Number()`
 * says, so the JSON Schema writes it as `number`.
 */
export const NUMBER_IN_PATH = "brickkit.effect.number-in-path";

const JSON_IDS = ["effect/schema/Json", "effect/schema/MutableJson"];

/**
 * What a client sends and receives for `Schema.Json` and `Schema.MutableJson`:
 * a recursive JSON value, as core's `t.Json()` says. Effect's own JSON Schema
 * of them is `{}`, which a client types as `unknown`. It exports as a `$ref`
 * to a `Json` definition, in the order of `t.Json()`'s union.
 */
const JsonValue: Schema.Codec<unknown> = Schema.Union([
  Schema.Null,
  Schema.Boolean,
  Schema.Number,
  Schema.String,
  Schema.Array(Schema.suspend(() => JsonValue)),
  Schema.Record(
    Schema.String,
    Schema.suspend(() => JsonValue),
  ),
]).annotate({ identifier: "Json" });

/** Whether `node` is `Schema.Json` or `Schema.MutableJson`. */
export const isJsonDeclaration = (node: SchemaAST.AST) =>
  SchemaAST.isDeclaration(node) &&
  JSON_IDS.includes((node.annotations as Json | undefined)?.representation?.id);

/**
 * Effect describes a field written `Schema.optional(X)` as `X | undefined`,
 * and its JSON codec writes `undefined` as `null`, so a JSON Schema document
 * of it says `X | null`. A Brick client never sends that and the server never
 * answers it (an `undefined` key is left out, as in core): `optional(X)` is
 * the key left out or `X`, as TypeBox's `Optional(X)` is. This writes it as
 * `optionalKey(X)`, at every depth. A `NullOr` stays `null`, and so does a
 * required `UndefinedOr`, which has no key to leave out.
 *
 * shortcut: `recur` is internal to effect 4.1.7, which is pinned, and the
 * parity test in packages/cli fails if an upgrade drops it. There is no
 * public way to rewrite a schema's nodes.
 */
function withoutUndefinedKeys(ast: SchemaAST.AST): SchemaAST.AST {
  const done = new WeakMap<SchemaAST.AST, SchemaAST.AST>();
  const visit = (node: SchemaAST.AST): SchemaAST.AST => {
    const known = done.get(node);
    if (known) return known;
    if (isJsonDeclaration(node)) {
      const json = SchemaAST.isOptional(node)
        ? Schema.optionalKey(JsonValue).ast
        : JsonValue.ast;
      done.set(node, json);
      return json;
    }
    const recur = (node as any).recur as
      | ((visit: (node: SchemaAST.AST) => SchemaAST.AST) => SchemaAST.AST)
      | undefined;
    let next = recur ? recur.call(node, visit) : node;
    if (
      SchemaAST.isOptional(next) &&
      SchemaAST.isUnion(next) &&
      !next.checks &&
      next.types.some(SchemaAST.isUndefined)
    ) {
      const kept = next.types.filter((type) => !SchemaAST.isUndefined(type));
      if (kept.length)
        next = Schema.optionalKey(
          Schema.make<Schema.Constraint>(
            kept.length === 1
              ? kept[0]!
              : new SchemaAST.Union(kept, next.options, next.annotations),
          ),
        ).ast;
    }
    done.set(node, next);
    return next;
  };
  return visit(ast);
}

const NON_FINITE = ["Infinity", "-Infinity", "NaN"];

const isNonFinite = (node: Json) =>
  node.type === "string" &&
  Array.isArray(node.enum) &&
  node.enum.length === NON_FINITE.length &&
  NON_FINITE.every((value) => node.enum.includes(value));

/**
 * `Schema.Number` encodes Infinity and NaN as strings, so its JSON Schema is
 * `number | "Infinity" | "-Infinity" | "NaN"`. A client works with numbers, as
 * with core's `t.Number()`, so the strings are dropped. JSON has no
 * Infinity or NaN: core's `JSON.stringify` writes them as `null`.
 */
function plainNumbers(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(plainNumbers);
  if (!node || typeof node !== "object") return node;
  if ((node as Json).description === NUMBER_IN_PATH) return { type: "number" };
  const entries = Object.entries(node as Json);
  const members = (node as Json).anyOf;
  if (
    Array.isArray(members) &&
    members.some((member: Json) => member?.type === "number") &&
    members.some((member: Json) => member && isNonFinite(member))
  ) {
    const kept = members.filter((member: Json) => !isNonFinite(member));
    const { anyOf: _, ...rest } = node as Json;
    return plainNumbers(
      kept.length === 1 ? { ...rest, ...kept[0] } : { ...rest, anyOf: kept },
    );
  }
  return Object.fromEntries(
    entries.map(([key, value]) => [key, plainNumbers(value)]),
  );
}

/**
 * The JSON Schema document of what a client sends and receives for `schema`:
 * `Schema.toJsonSchemaDocument`, with an optional key as a key that may be
 * left out and a number as a number. Core's OpenAPI document, MCP tools and
 * client contract read the same.
 */
export function toJsonSchemaDocument(schema: Schema.Constraint): {
  schema: Json;
  definitions: Record<string, Json>;
} {
  const encoded = SchemaAST.toEncoded(schema.ast);
  const rewritten = withoutUndefinedKeys(encoded);
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(
    rewritten === encoded ? schema : Schema.make<Schema.Constraint>(rewritten),
  );
  return {
    schema: plainNumbers(root) as Json,
    definitions: plainNumbers(definitions) as Record<string, Json>,
  };
}
