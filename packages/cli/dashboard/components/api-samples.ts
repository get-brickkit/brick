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
    .map(([name, typed]) => `${name}=${typed}`)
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

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export function curlSample(request: BuiltRequest): string {
  const first =
    request.method === "GET"
      ? `curl ${quote(request.url)}`
      : request.method === "HEAD"
        ? `curl -I ${quote(request.url)}`
        : `curl -X ${request.method} ${quote(request.url)}`;
  return [
    first,
    ...Object.entries(request.headers).map(
      ([name, value]) => `-H ${quote(`${name}: ${value}`)}`,
    ),
    ...(request.cookie === undefined ? [] : [`-b ${quote(request.cookie)}`]),
    ...(request.body === undefined ? [] : [`-d ${quote(request.body)}`]),
  ].join(" \\\n  ");
}

/** A JSON body as `JSON.stringify({...})` when it parses, else the text as a string. */
function bodySource(request: BuiltRequest): string | undefined {
  if (request.body === undefined) return undefined;
  if (request.headers["content-type"]?.includes("json"))
    try {
      const parsed: unknown = JSON.parse(request.body);
      return `JSON.stringify(${JSON.stringify(parsed, null, 2).replace(/\n/g, "\n  ")})`;
    } catch {
      // Not JSON as typed: sent as the text it is.
    }
  return JSON.stringify(request.body);
}

export function fetchSample(request: BuiltRequest): string {
  const headers = {
    ...request.headers,
    ...(request.cookie === undefined ? {} : { cookie: request.cookie }),
  };
  const body = bodySource(request);
  const options = [
    ...(request.method === "GET"
      ? []
      : [`  method: ${JSON.stringify(request.method)},`]),
    ...(Object.keys(headers).length === 0
      ? []
      : [
          `  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, "\n  ")},`,
        ]),
    ...(body === undefined ? [] : [`  body: ${body},`]),
  ];
  const call =
    options.length === 0
      ? `fetch(${JSON.stringify(request.url)})`
      : `fetch(${JSON.stringify(request.url)}, {\n${options.join("\n")}\n})`;
  return `const response = await ${call};\nconst data = await response.json();`;
}

/** A response body as it reads best: JSON indented, anything else as it came. */
export function prettyBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}
