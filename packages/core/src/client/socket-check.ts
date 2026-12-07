// Checks what a server sends on a socket against the schema its contract holds.
// Browser-safe: no schema library. A contract schema is JSON in which each node
// names its kind in `__brick_kind`, and this follows TypeBox's checker for those
// kinds, which test/socket-check.test.ts holds it to.

type Schema = Record<string, any>;

/** The kinds a socket schema may hold: JSON values only. */
export const SOCKET_SCHEMA_KINDS: ReadonlySet<string> = new Set([
  "Array",
  "Boolean",
  "Integer",
  "Intersect",
  "Literal",
  "Never",
  "Null",
  "Number",
  "Object",
  "Ref",
  "Record",
  "String",
  "This",
  "Tuple",
  "Union",
]);

const kindOf = (node: Schema): string | undefined =>
  typeof node.__brick_kind === "string" &&
  SOCKET_SCHEMA_KINDS.has(node.__brick_kind)
    ? node.__brick_kind
    : undefined;

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const has = (value: unknown): boolean => value !== undefined;

const inRange = (s: Schema, n: number) =>
  (!has(s.exclusiveMaximum) || n < s.exclusiveMaximum) &&
  (!has(s.exclusiveMinimum) || n > s.exclusiveMinimum) &&
  (!has(s.minimum) || n >= s.minimum) &&
  (!has(s.maximum) || n <= s.maximum) &&
  (!has(s.multipleOf) || n % s.multipleOf === 0);

/** A key for deep equality of JSON values, whatever the order of an object's keys. */
const identity = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(identity)}]`
    : isRecord(value)
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${identity(value[key])}`)}}`
      : JSON.stringify(value);

/** The property names a schema declares, as an `unevaluatedProperties` check reads them. */
function keyNames(schema: Schema): string[] {
  switch (kindOf(schema)) {
    case "Intersect":
      return schema.allOf.flatMap(keyNames);
    case "Union": {
      const sets: string[][] = schema.anyOf.map(keyNames);
      return sets.length
        ? sets.reduce((a, b) => a.filter((key) => b.includes(key)))
        : [];
    }
    case "Tuple":
      return (schema.items ?? []).map((_: unknown, i: number) => String(i));
    case "Array":
      return ["[number]"];
    case "Object":
      return Object.getOwnPropertyNames(schema.properties);
    case "Record":
      return Object.getOwnPropertyNames(schema.patternProperties).map((key) =>
        key.startsWith("^") && key.endsWith("$") ? key.slice(1, -1) : key,
      );
    default:
      return [];
  }
}

/** The schema a `Ref` or `This` names, by the `$id` of an enclosing node. */
function deref(schema: Schema, refs: Schema[]): Schema {
  const target = refs.find((ref) => ref.$id === schema.$ref);
  if (!target)
    throw new Error(`Unable to dereference schema with $id '${schema.$ref}'`);
  const kind = kindOf(target);
  return kind === "Ref" || kind === "This" ? deref(target, refs) : target;
}

function matches(schema: Schema, refs: Schema[], value: unknown): boolean {
  if (
    typeof schema.$id === "string" &&
    !refs.some((ref) => ref.$id === schema.$id)
  )
    refs.push(schema);
  const visit = (node: Schema, item: unknown) => matches(node, refs, item);
  switch (kindOf(schema)) {
    case "Boolean":
      return typeof value === "boolean";
    case "Null":
      return value === null;
    case "Never":
      return false;
    case "Literal":
      return value === schema.const;
    case "Number":
      return Number.isFinite(value) && inRange(schema, value as number);
    case "Integer":
      return Number.isInteger(value) && inRange(schema, value as number);
    case "String":
      return (
        typeof value === "string" &&
        (!has(schema.minLength) || value.length >= schema.minLength) &&
        (!has(schema.maxLength) || value.length <= schema.maxLength) &&
        (!has(schema.pattern) || new RegExp(schema.pattern).test(value)) &&
        // A format needs a validator, and a browser registers none.
        !has(schema.format)
      );
    case "Union":
      return schema.anyOf.some((inner: Schema) => visit(inner, value));
    case "Ref":
    case "This":
      return visit(deref(schema, refs), value);
    case "Intersect": {
      if (!schema.allOf.every((inner: Schema) => visit(inner, value)))
        return false;
      const extra = schema.unevaluatedProperties;
      if (extra !== false && !(isRecord(extra) && kindOf(extra))) return true;
      const declared = new RegExp(
        `^(${keyNames(schema)
          .map((key) => `(${key})`)
          .join("|")})$`,
      );
      return Object.getOwnPropertyNames(value).every(
        (key) =>
          declared.test(key) ||
          (extra !== false && visit(extra, (value as Schema)[key])),
      );
    }
    case "Array": {
      if (!Array.isArray(value)) return false;
      if (has(schema.minItems) && !(value.length >= schema.minItems))
        return false;
      if (has(schema.maxItems) && !(value.length <= schema.maxItems))
        return false;
      if (!value.every((item) => visit(schema.items, item))) return false;
      if (
        schema.uniqueItems === true &&
        new Set(value.map(identity)).size !== value.length
      )
        return false;
      const counted =
        has(schema.contains) ||
        Number.isFinite(schema.minContains) ||
        Number.isFinite(schema.maxContains);
      if (!counted) return true;
      const count = value.filter(
        (item) => has(schema.contains) && visit(schema.contains, item),
      ).length;
      return (
        count > 0 &&
        !(Number.isFinite(schema.minContains) && count < schema.minContains) &&
        !(Number.isFinite(schema.maxContains) && count > schema.maxContains)
      );
    }
    case "Tuple": {
      if (!Array.isArray(value)) return false;
      if (schema.items === undefined && value.length !== 0) return false;
      if (value.length !== schema.maxItems) return false;
      return (schema.items ?? []).every((inner: Schema, i: number) =>
        visit(inner, value[i]),
      );
    }
    case "Object": {
      if (!isRecord(value)) return false;
      const present = Object.getOwnPropertyNames(value);
      if (
        has(schema.minProperties) &&
        !(present.length >= schema.minProperties)
      )
        return false;
      if (
        has(schema.maxProperties) &&
        !(present.length <= schema.maxProperties)
      )
        return false;
      const known = Object.getOwnPropertyNames(schema.properties);
      for (const key of known) {
        const required = schema.required?.includes(key);
        if (
          (required || has(value[key])) &&
          !visit(schema.properties[key], value[key])
        )
          return false;
      }
      if (schema.additionalProperties === false)
        return present.every((key) => known.includes(key));
      if (isRecord(schema.additionalProperties))
        return present.every(
          (key) =>
            known.includes(key) ||
            visit(schema.additionalProperties, value[key]),
        );
      return true;
    }
    case "Record": {
      if (!isRecord(value)) return false;
      const keys = Object.getOwnPropertyNames(value);
      if (has(schema.minProperties) && !(keys.length >= schema.minProperties))
        return false;
      if (has(schema.maxProperties) && !(keys.length <= schema.maxProperties))
        return false;
      const [pattern, member] = Object.entries<Schema>(
        schema.patternProperties,
      )[0]!;
      const named = new RegExp(pattern);
      const extra = schema.additionalProperties;
      const entries = Object.entries(value);
      return (
        entries.every(
          ([key, item]) => !named.test(key) || visit(member, item),
        ) &&
        (!isRecord(extra) ||
          entries.every(
            ([key, item]) => named.test(key) || visit(extra, item),
          )) &&
        (extra !== false || keys.every((key) => named.test(key)))
      );
    }
    default:
      throw new Error("Unknown type");
  }
}

/**
 * A function that says whether a value is one the contract's schema describes.
 *
 * @param schema - A schema as `serializeSocketSchema` or the CLI's contract holds it.
 * @throws When the schema is not one of the kinds a socket schema may hold.
 */
export function socketChecker(schema: unknown): (value: unknown) => boolean {
  if (!isRecord(schema) || !kindOf(schema))
    throw new Error("Invalid socket contract schema");
  return (value) => matches(schema, [], value);
}
