import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// What Brick 0.16 (the Elysia version) answered, frozen in `fixtures/wire/*.json`. They are the wire contract: apps and typed clients written against 0.16 must see the same routes, JSON, headers and socket frames. Change a file only when the wire changes on purpose.

const DIR = join(import.meta.dir, "fixtures", "wire");

/** What a `Request` argument stands for in a key: the multipart boundary is random, so it is named. */
async function keyOf(arg: unknown) {
  if (!(arg instanceof Request)) return arg;
  const type = arg.headers.get("content-type") ?? "";
  const boundary = /boundary=([^;]+)/.exec(type)?.[1];
  const unbound = (text: string) =>
    boundary ? text.replaceAll(boundary, "BOUNDARY") : text;
  return {
    request: [
      arg.method,
      arg.url,
      [...arg.headers].map(([name, value]) => [name, unbound(value)]).sort(),
      arg.body ? unbound(await arg.clone().text()) : null,
    ],
  };
}

const files = new Map<string, Record<string, unknown>>();
function fixture(file: string) {
  let entries = files.get(file);
  if (!entries) {
    const path = join(DIR, `${file}.json`);
    entries = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    files.set(file, entries!);
  }
  return entries!;
}

/**
 * What 0.16 answered for scenario `name` called with `args`: JSON, or `Request`s that are read for their method, URL, headers and body. A name is `file/scenario`; `file` is the fixture that holds it.
 */
export async function recorded<T = any>(
  name: string,
  ...args: unknown[]
): Promise<T> {
  const [file] = name.split("/") as [string];
  const key = `${name} ${JSON.stringify(await Promise.all(args.map(keyOf)))}`;
  const entries = fixture(file);
  if (!(key in entries))
    throw new Error(
      `No frozen 0.16 answer for ${key} in fixtures/wire/${file}.json.`,
    );
  return entries[key] as T;
}

/** A response as the fixtures keep it. */
export type Captured = {
  status: number;
  headers: [string, string][];
  body: string;
};

/** The recorded answer to a request, as a `Response` again. */
export async function recordedResponse(
  name: string,
  ...args: unknown[]
): Promise<Response> {
  const { status, headers, body } = await recorded<Captured>(name, ...args);
  return new Response([204, 205, 304].includes(status) ? null : body, {
    status,
    headers,
  });
}
