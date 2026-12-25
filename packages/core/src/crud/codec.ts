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

/** What the Postgres driver reads an `interval` as. */
type Interval = { months: number; days: number; microseconds: bigint };
const isInterval = (value: object): value is Interval =>
  "months" in value &&
  "days" in value &&
  "microseconds" in value &&
  typeof value.microseconds === "bigint";

/** An interval as Postgres writes it: `1 year 2 mons -3 days +04:05:06.7`. */
function intervalText({ months, days, microseconds }: Interval): string {
  if (microseconds === 2n ** 63n - 1n) return "infinity";
  if (microseconds === -(2n ** 63n)) return "-infinity";
  const parts: string[] = [];
  // Postgres signs a positive part only after a negative one.
  let plus = "";
  for (const [count, unit] of [
    [Math.trunc(months / 12), "year"],
    [months % 12, "mon"],
    [days, "day"],
  ] as const) {
    if (!count) continue;
    parts.push(
      `${count > 0 ? plus : ""}${count} ${unit}${count === 1 ? "" : "s"}`,
    );
    plus = count < 0 ? "+" : "";
  }
  if (microseconds || !parts.length) {
    const size = microseconds < 0n ? -microseconds : microseconds;
    const seconds = size / 1_000_000n;
    const clock = [seconds / 3600n, (seconds / 60n) % 60n, seconds % 60n]
      .map((part) => String(part).padStart(2, "0"))
      .join(":");
    const fraction = String(size % 1_000_000n).padStart(6, "0");
    parts.push(
      `${microseconds < 0n ? "-" : plus}${clock}.${fraction}`.replace(
        /\.?0+$/,
        "",
      ),
    );
  }
  return parts.join(" ");
}

/** A row value as JSON carries it: dates as ISO strings, bigints as decimal strings, intervals as Postgres writes them. */
export function jsonValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return value.map(jsonValue);
  if (value && typeof value === "object" && isInterval(value))
    return intervalText(value);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, jsonValue(item)]),
    );
  return value;
}

/** Whether the day a text starts with exists: `new Date` moves 30 February into March. */
function dayExists(text: string): boolean {
  const day = /^\d{4}-\d\d-\d\d(?!\d)/.exec(text)?.[0];
  return !day || new Date(day).getUTCDate() === Number(day.slice(8));
}

const INTEGER = String.raw`\d+(?:_\d+)*|0x(?:_?[\da-f])+|0o(?:_?[0-7])+|0b(?:_?[01])+`;
const integerPattern = new RegExp(String.raw`^\s*[+-]?(?:${INTEGER})\s*$`, "i");
const numericPattern = new RegExp(
  String.raw`^\s*[+-]?(?:${INTEGER}|(?:\d+(?:_\d+)*\.?|(?:\d+(?:_\d+)*)?\.\d+(?:_\d+)*)(?:e[+-]?\d+(?:_\d+)*)?|nan|inf|infinity)\s*$`,
  "i",
);
const isInt64 = (text: string): boolean => {
  if (!integerPattern.test(text)) return false;
  const size = BigInt(text.replace(/[\s_+-]/g, ""));
  const value = text.includes("-") ? -size : size;
  return BigInt.asIntN(64, value) === value;
};
/** Every date, time and interval has a digit or one of these words. */
const hasTimeWord = /\d|now|today|tomorrow|yesterday|epoch|infinity|allballs/i;
/** Starts with an hour past 24, or a minute or second past 60. `30:05.5` is minutes. */
const badClock =
  /^(?:\d{4}-\d\d-\d\d[T ])?(?:(?:2[5-9]|[3-9]\d):\d\d(?![\d.])|\d\d:[6-9]\d(?![\d.])|\d\d:\d\d:(?:6[1-9]|[7-9]\d))/i;
const isMoment = (text: string): boolean =>
  hasTimeWord.test(text) &&
  !badClock.test(text) &&
  // JavaScript counts the years BC from 0, so their leap years differ.
  (/bc/i.test(text) || dayExists(text));

/**
 * Whether Postgres can read a text as the column's type, which it otherwise
 * answers with an error. Dates have too many forms to check in full: a text
 * passes unless it is certainly not one.
 */
const POSTGRES_READS: Record<string, (text: string) => boolean> = {
  PgUUID: (text) =>
    /^[\da-f]{4}(?:-?[\da-f]{4}){7}$/i.test(text.replace(/^\{(.*)\}$/, "$1")),
  PgNumeric: (text) => numericPattern.test(text),
  PgBigInt64: isInt64,
  PgBigSerial64: isInt64,
  PgBigIntString: isInt64,
  PgDateString: isMoment,
  PgTimestampString: isMoment,
  PgTime: isMoment,
  PgInterval: (text) => hasTimeWord.test(text),
};

/**
 * A JSON value as its column stores it: an ISO string becomes a Date for a date
 * column, an integer string a BigInt for a bigint column.
 *
 * @returns `undefined` when the string can't be a value of the column.
 */
export function columnValue(column: Column, value: unknown): unknown {
  if (typeof value !== "string" || kindOf(column) === "array") return value;
  if (POSTGRES_READS[column.columnType]?.(value) === false) return undefined;
  if (kindOf(column) === "date") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) || !dayExists(value) ? undefined : date;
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

/** Whether a column sorts; all but `boolean` also take ordered filters. */
export const isSortable = (column: Column): boolean =>
  ["string", "number", "date", "bigint", "boolean"].includes(kindOf(column)) &&
  // `blob({ mode: "bigint" })` holds the digits as text: SQLite puts 10 before 9.
  column.columnType !== "SQLiteBigInt";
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

/**
 * Whether a column holds times finer than a `Date` does. A cursor carries such
 * a value as Postgres writes it, so its tie matches its row.
 */
export const isMicrosecondTime = (column: Column): boolean =>
  ["PgTimestamp", "PgTimestampString"].includes(column.columnType) &&
  ((column as { precision?: number }).precision ?? 6) > 3;

const microsecondTime =
  /^(\d{4,6})-(0[1-9]|1[0-2])-(\d\d)[T ](?:[01]\d|2[0-3])(?::[0-5]\d){2}(?:\.\d{1,6})?(?:Z|[+-](?:0\d|1[0-5])(?::[0-5]\d){0,2})?( BC)?$/;

/** Whether Postgres can read a text as a time. It answers any other with an error, and a client can send what it likes. */
function isMicrosecondText(text: string): boolean {
  if (/^-?infinity$/.test(text)) return true;
  const [, year, month, day, bc] = microsecondTime.exec(text) ?? [];
  if (!year) return false;
  // The years Postgres holds, less one at each end for the time zone.
  if (+year < 1 || +year > (bc ? 4712 : 294_275)) return false;
  // The calendar repeats every 400 years, and `Date` ends before Postgres does.
  const cycle = 2000 + ((bc ? 1 - +year : +year) % 400);
  const days = new Date(Date.UTC(cycle, +month!, 0)).getUTCDate();
  return +day! >= 1 && +day! <= days;
}

/** Whether a cursor's value is one its column could have given. */
const isCursorValue = (column: Column, value: unknown): boolean =>
  isMicrosecondTime(column)
    ? typeof value === "string" && isMicrosecondText(value)
    : Schema.is(Schema.toType(columnSchema(column)))(value);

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
        !isCursorValue(column, (parsed as unknown[][])[1]![index]),
    )
  )
    return invalid("Invalid cursor for this orderBy");
  return parsed[1];
}
