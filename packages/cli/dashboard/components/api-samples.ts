/*
 * The request Try it sends, and the code samples that show it: both come from
 * one `RequestDraft` (the operation and what the reader typed), so a sample
 * is always the call the Send button makes.
 */
import type { ParamLocation } from "./api-schema";

/** The model key of a parameter's field. */
export const fieldKey = (parameter: {
  location: ParamLocation;
  name: string;
}): string => `${parameter.location}:${parameter.name}`;

export interface RequestDraft {
  method: string;
  /** The server's address, with no trailing slash needed. */
  server: string;
  /** The path as the document writes it, `/users/{id}`. */
  path: string;
  parameters: ReadonlyArray<{ location: ParamLocation; name: string }>;
  /** What was typed, by `fieldKey`. */
  values: Readonly<Record<string, string>>;
  contentType: string | undefined;
  body: string;
}

export interface BuiltRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** The cookie parameters as one `Cookie` value. */
  cookie?: string;
}

const NO_BODY = new Set(["GET", "HEAD"]);

/** The call the draft stands for. A path parameter left empty stays `{name}`; other empty ones are left out. */
export function buildRequest(draft: RequestDraft): BuiltRequest {
  const method = draft.method.toUpperCase();
  const value = (location: ParamLocation, name: string) =>
    draft.values[fieldKey({ location, name })] ?? "";
  const path = draft.path.replace(/\{([^}]+)\}/g, (whole, name: string) => {
    const typed = value("path", name);
    return typed === "" ? whole : encodeURIComponent(typed);
  });
  const of = (location: ParamLocation) =>
    draft.parameters
      .filter((parameter) => parameter.location === location)
      .map(
        (parameter) =>
          [parameter.name, value(location, parameter.name)] as const,
      )
      .filter(([, typed]) => typed !== "");
  const query = of("query")
    .map(
      ([name, typed]) =>
        `${encodeURIComponent(name)}=${encodeURIComponent(typed)}`,
    )
    .join("&");
  const headers: Record<string, string> = {};
  const cookie = of("cookie")
    // Only `;` is escaped: it would end the pair, and a value pasted from a browser is already encoded.
    .map(([name, typed]) => `${name}=${typed.replaceAll(";", "%3B")}`)
    .join("; ");
  const body =
    draft.body.trim() !== "" && !NO_BODY.has(method) ? draft.body : undefined;
  if (body !== undefined && draft.contentType)
    headers["content-type"] = draft.contentType;
  for (const [name, typed] of of("header")) headers[name.toLowerCase()] = typed;
  return {
    method,
    url: `${draft.server.replace(/\/+$/, "")}${path}${query ? `?${query}` : ""}`,
    headers,
    ...(body === undefined ? {} : { body }),
    ...(cookie === "" ? {} : { cookie }),
  };
}

/** A body value as the text of a content type: JSON as written, a form as `a=1&b=2`. */
export function exampleText(contentType: string, example: unknown): string {
  if (example === undefined || example === null) return "";
  if (typeof example === "string") return example;
  if (
    contentType.includes("x-www-form-urlencoded") &&
    typeof example === "object" &&
    example !== null &&
    !Array.isArray(example)
  )
    return new URLSearchParams(
      Object.entries(example).map(([name, entry]) => [
        name,
        typeof entry === "string" ? entry : JSON.stringify(entry),
      ]),
    ).toString();
  return JSON.stringify(example, null, 2);
}

/** A response body as it reads best: JSON indented, anything else as it came. */
export function prettyBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}
