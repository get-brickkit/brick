import { Schema, SchemaTransformation } from "effect";
import type { Column } from "drizzle-orm";
import type { AnySchema } from "../action";
import { BadRequest, NotFound } from "../errors";
import { NUMBER_IN_PATH, isJsonDeclaration } from "../json-schema";

const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** A failure thrown while building a query: `perform` turns it into the call's failure. */
export const reject = (
  code: "BAD_REQUEST" | "NOT_FOUND",
  message: string,
): BadRequest | NotFound =>
  code === "BAD_REQUEST"
    ? new BadRequest({ message })
    : new NotFound({ message });

export const invalid = (message: string): never => {
  throw reject("BAD_REQUEST", message);
};

export type ColumnKind =
  | "string"
  | "number"
  | "boolean"
  | "date"
  | "bigint"
  | "json"
  | "array"
  | "buffer"
  | "custom";

/** What a column holds, from drizzle's `dataType` (`"number int53"`, `"object date"`). */
export function kindOf(column: Column): ColumnKind {
  const [type, constraint] = String(column.dataType).split(" ");
  if ((column as { dimensions?: number }).dimensions) return "array";
  if (type === "object")
    return constraint === "date"
      ? "date"
      : constraint === "json"
        ? "json"
        : constraint === "buffer"
          ? "buffer"
          : "custom";
  return type as ColumnKind;
}

/** A row value as JSON carries it: dates as ISO strings, bigints as decimal strings. */
export function jsonValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return value.map(jsonValue);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, jsonValue(item)]),
    );
  return value;
}

/**
 * A JSON value as its column stores it: an ISO string becomes a Date for a date
 * column, an integer string a BigInt for a bigint column.
 *
 * @returns `undefined` when the string can't be a value of the column.
 */
export function columnValue(column: Column, value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (kindOf(column) === "date") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  if (kindOf(column) === "bigint")
    return /^-?\d+$/.test(value) ? BigInt(value) : undefined;
  return value;
}

/** `columnValue`, with a string the column can't hold rejected as a bad request. */
export function databaseValue(column: Column, value: unknown): unknown {
  const stored = columnValue(column, value);
  return stored === undefined && value !== undefined
    ? invalid(`Invalid value for column '${column.name}'`)
    : stored;
}

const NOT_JSON = new Set([
  "Declaration",
  "BigInt",
  "Symbol",
  "UniqueSymbol",
  "Undefined",
  "Void",
]);

/** @throws When the schema holds a value JSON can't carry. */
export function checkJsonSchema(schema: AnySchema): void {
  const seen = new Set<object>();
  const walk = (ast: any): void => {
    if (seen.has(ast)) return;
    seen.add(ast);
    if (isJsonDeclaration(ast)) return;
    if (NOT_JSON.has(ast._tag))
      throw new Error(
        `CRUD schema '${ast._tag}' is not JSON-safe; use string date-time or decimal strings`,
      );
    if (ast._tag === "Suspend") return walk(ast.thunk());
    for (const child of [
      ...(ast.propertySignatures?.map((p: any) => p.type) ?? []),
      ...(ast.indexSignatures?.map((i: any) => i.type) ?? []),
      ...(ast.elements ?? []),
      ...(ast.rest ?? []),
      ...(ast.types ?? []),
    ])
      walk(child);
  };
  walk(Schema.toType(schema).ast);
}

/** Column types that sort; all but `boolean` also take ordered filters. */
export const SORTABLE_TYPES = new Set<ColumnKind>([
  "string",
  "number",
  "date",
  "bigint",
  "boolean",
]);
export const ORDERED_TYPES = new Set<ColumnKind>([
  "string",
  "number",
  "date",
  "bigint",
]);
/** Column types no value filter can compare. */
export const UNFILTERABLE_TYPES = new Set<ColumnKind>([
  "json",
  "array",
  "buffer",
  "custom",
]);

/** The JSON value of a column: what `read` shows and `create` and `update` take. */
export function columnSchema(column: Column): AnySchema {
  const c = column as Column & { enumValues?: string[] };
  let schema: AnySchema;
  if (c.enumValues?.length) schema = Schema.Literals(c.enumValues);
  else
    switch (kindOf(column)) {
      case "string":
        schema = Schema.String;
        break;
      case "number":
        schema = Schema.Finite;
        break;
      case "boolean":
        schema = Schema.Boolean;
        break;
      case "date":
        schema = Schema.String.check(Schema.isPattern(isoPattern));
        break;
      case "bigint":
        schema = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9][0-9]*)$/));
        break;
      case "array":
        schema = Schema.Array(Schema.Unknown);
        break;
      default:
        schema = Schema.Unknown;
    }
  return c.notNull ? schema : Schema.NullOr(schema);
}

/** The schema without its `null` member, for filter values. */
export function withoutNull(schema: AnySchema): AnySchema {
  const { ast } = schema as { ast: any };
  if (ast._tag !== "Union") return schema;
  const rest = ast.types.filter((member: any) => member._tag !== "Null");
  return rest.length === ast.types.length
    ? schema
    : (Schema.Union(
        rest.map((member: any) => Schema.make(member)),
      ) as unknown as AnySchema);
}

/** The schema of a resource's `:id`: a string on the wire for a number column, as paths carry it. */
export const idSchema = (column: Column, wire: boolean): AnySchema =>
  kindOf(column) === "number"
    ? wire
      ? Schema.String.annotate({ description: NUMBER_IN_PATH }).pipe(
          Schema.decodeTo(Schema.Finite, SchemaTransformation.numberFromString),
        )
      : Schema.Finite
    : Schema.String;

/** An opaque list cursor: the orderBy it was made for, and the last row's sort values. */
export function encodeCursor(spec: string, values: unknown[]): string {
  return Buffer.from(JSON.stringify([spec, values.map(jsonValue)])).toString(
    "base64url",
  );
}

/** The sort values a client cursor holds, checked against the columns they bind to. */
export function decodeCursor(
  cursor: string,
  spec: string,
  keyset: { column: Column }[],
): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString());
  } catch {
    return invalid("Invalid cursor");
  }
  if (
    !Array.isArray(parsed) ||
    parsed[0] !== spec ||
    !Array.isArray(parsed[1]) ||
    parsed[1].length !== keyset.length ||
    keyset.some(
      ({ column }, index) =>
        !Schema.is(Schema.toType(columnSchema(column)))(
          (parsed as unknown[][])[1][index],
        ),
    )
  )
    return invalid("Invalid cursor for this orderBy");
  return parsed[1];
}
