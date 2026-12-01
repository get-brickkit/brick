/** `serializeSocketSchema(t.Json())` of `@brickkit/core`: any JSON value, under `$id`. test/protocol.test.ts holds it to core's. */
const jsonValue = ($id: string) => ({
  $id,
  anyOf: [
    { type: "null", __brick_kind: "Null" },
    { type: "boolean", __brick_kind: "Boolean" },
    { type: "number", __brick_kind: "Number" },
    { type: "string", __brick_kind: "String" },
    {
      type: "array",
      items: { $ref: $id, __brick_kind: "This" },
      __brick_kind: "Array",
    },
    {
      type: "object",
      patternProperties: { "^(.*)$": { $ref: $id, __brick_kind: "This" } },
      __brick_kind: "Record",
    },
  ],
  __brick_kind: "Union",
});

type Json = Record<string, any>;

const KIND = "__brick_kind";

const pick = (schema: Json, keys: string[]): Json =>
  Object.fromEntries(
    keys
      .filter((key) => schema[key] !== undefined)
      .map((key) => [key, schema[key]]),
  );

const NUMBER_KEYS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
];
const LENGTH_KEYS = ["minItems", "maxItems", "uniqueItems"];

/**
 * A JSON Schema document, as an Effect app writes it, in the form a browser
 * contract holds a socket's output (see `serializeSocketSchema`): each node
 * names its TypeBox kind in `__brick_kind`, so the client checks what the
 * server sends with TypeBox as for a core app. A `$ref` is written out in
 * place. A definition that refers to itself keeps a `$id` and is referred to
 * by `This` nodes, as TypeBox's `Recursive` is, which its checker resolves
 * from the enclosing `$id`. A `format` is dropped: TypeBox fails a string
 * whose format nobody registered, and the browser registers none. Effect's own
 * formats (`uuid`, `byte`) come with a `pattern`, which is kept.
 *
 * @throws When a reference does not resolve, or a type is one JSON has none of.
 */
export function jsonToSocketSchema(root: unknown): unknown {
  const defs: Json = (root as Json | undefined)?.$defs ?? {};
  const resolving: string[] = [];
  const recursive = new Set<string>();
  let anyCount = 0;
  const any = () => jsonValue(`Json${anyCount++}`);
  const convert = (node: unknown): Json => {
    if (node === undefined || node === true) return any() as Json;
    if (node === false) return { not: {}, [KIND]: "Never" };
    if (!node || typeof node !== "object")
      throw new Error("Invalid socket schema");
    const schema = node as Json;
    if (typeof schema.$ref === "string") {
      const name = schema.$ref.split("/").pop()!;
      if (!schema.$ref.startsWith("#/$defs/") || !(name in defs))
        throw new Error(`unresolved schema reference '${schema.$ref}'`);
      if (resolving.includes(name)) {
        recursive.add(name);
        return { $ref: name, [KIND]: "This" };
      }
      resolving.push(name);
      try {
        const body = convert(defs[name]);
        return recursive.has(name) ? { ...body, $id: name } : body;
      } finally {
        resolving.pop();
      }
    }
    if (Object.hasOwn(schema, "const"))
      return {
        const: schema.const,
        type: schema.const === null ? "null" : typeof schema.const,
        [KIND]: "Literal",
      };
    if (schema.enum)
      return {
        anyOf: schema.enum.map((value: unknown) => convert({ const: value })),
        [KIND]: "Union",
      };
    const variants = schema.anyOf ?? schema.oneOf;
    if (variants || schema.allOf) {
      const { anyOf: _any, oneOf: _one, allOf: _all, ...own } = schema;
      // A member that names no type checks the node's own: `{ minLength: 2 }` beside `type: "string"`.
      const typed = (member: unknown) =>
        convert(
          typeof own.type === "string" &&
            member &&
            typeof member === "object" &&
            !("type" in member)
            ? { type: own.type, ...member }
            : member,
        );
      const combined = variants
        ? { anyOf: variants.map(convert), [KIND]: "Union" }
        : { allOf: schema.allOf.map(typed), [KIND]: "Intersect" };
      // The node's own type and checks hold beside its alternatives.
      return own.type === undefined
        ? combined
        : { allOf: [convert(own), combined], [KIND]: "Intersect" };
    }
    if (Array.isArray(schema.type))
      return {
        anyOf: schema.type.map((type: string) => convert({ ...schema, type })),
        [KIND]: "Union",
      };
    switch (schema.type) {
      case "string":
        return {
          type: "string",
          ...pick(schema, ["minLength", "maxLength", "pattern"]),
          [KIND]: "String",
        };
      case "number":
      case "integer":
        return {
          type: schema.type,
          ...pick(schema, NUMBER_KEYS),
          [KIND]: schema.type === "integer" ? "Integer" : "Number",
        };
      case "boolean":
        return { type: "boolean", [KIND]: "Boolean" };
      case "null":
        return { type: "null", [KIND]: "Null" };
      case "array":
        return schema.prefixItems
          ? {
              type: "array",
              items: schema.prefixItems.map(convert),
              additionalItems: false,
              ...pick(schema, ["minItems", "maxItems"]),
              [KIND]: "Tuple",
            }
          : {
              type: "array",
              items: convert(schema.items),
              ...pick(schema, LENGTH_KEYS),
              [KIND]: "Array",
            };
      case "object": {
        const extra = schema.additionalProperties;
        if (!schema.properties && extra && typeof extra === "object")
          return {
            type: "object",
            patternProperties: { "^(.*)$": convert(extra) },
            ...pick(schema, ["minProperties", "maxProperties"]),
            [KIND]: "Record",
          };
        return {
          type: "object",
          properties: Object.fromEntries(
            Object.entries(schema.properties ?? {}).map(([key, child]) => [
              key,
              convert(child),
            ]),
          ),
          ...(schema.required?.length && { required: schema.required }),
          ...pick(schema, ["minProperties", "maxProperties"]),
          ...(extra !== undefined && {
            additionalProperties:
              typeof extra === "boolean" ? extra : convert(extra),
          }),
          [KIND]: "Object",
        };
      }
      case undefined:
        return any() as Json;
      default:
        throw new Error(`unsupported socket schema type '${schema.type}'`);
    }
  };
  return convert(root);
}
