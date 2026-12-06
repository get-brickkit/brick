import { Kind, TransformKind, type TSchema } from "@sinclair/typebox";
import { SOCKET_SCHEMA_KINDS } from "./client/socket-check";

/** Keep validators browser-safe and reject schemas whose behavior cannot cross JSON. */
export function serializeSocketSchema(
  schema: TSchema,
  path = "schema",
): unknown {
  const visit = (value: unknown, at: string): unknown => {
    if (Array.isArray(value))
      return value.map((child, i) => visit(child, `${at}[${i}]`));
    if (!value || typeof value !== "object") return value;
    if (TransformKind in value)
      throw new Error("Socket schemas cannot contain transforms");
    const entries = Object.entries(value).map(([key, child]) => [
      key,
      visit(child, `${at}.${key}`),
    ]);
    if (Kind in value) {
      if (
        typeof value[Kind] !== "string" ||
        !SOCKET_SCHEMA_KINDS.has(value[Kind])
      )
        throw new Error(
          `Socket schemas must describe JSON values (got kind "${String(value[Kind])}" at ${at}); use t.Json() for any JSON value`,
        );
      if ("format" in value || "__brick_kind" in value)
        throw new Error(
          "Socket schemas cannot contain formats or reserved __brick_kind annotations",
        );
      entries.push(["__brick_kind", value[Kind]]);
    }
    return Object.fromEntries(entries);
  };
  return visit(schema, path);
}
