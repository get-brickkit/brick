import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// What classic core answered, as recorded in `fixtures/wire/*.json`. The tests compare Effect against these instead of running classic. `fixtures/record.ts` re-records them against live classic: `bun run --cwd packages/effect record:wire`.

const DIR = join(import.meta.dir, "fixtures", "wire");

/** Set by `fixtures/record.ts`: the live classic scenarios, and what they answered. */
export const RECORDER = Symbol.for("brickkit.effect.test.wireRecorder");
export type Recorder = {
  scenarios: Record<string, (...args: any[]) => unknown>;
  recorded: Map<string, Record<string, unknown>>;
};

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
 * What classic core answered for scenario `name` called with `args`: JSON, or `Request`s that are read for their method, URL, headers and body. A name is `file/scenario`; `file` is the fixture that holds it.
 */
export async function classic<T = any>(
  name: string,
  ...args: unknown[]
): Promise<T> {
  const [file] = name.split("/") as [string];
  const key = `${name} ${JSON.stringify(await Promise.all(args.map(keyOf)))}`;
  const recorder: Recorder | undefined = (globalThis as any)[RECORDER];
  if (recorder) {
    const scenario = recorder.scenarios[name];
    if (!scenario) throw new Error(`No classic scenario ${name}`);
    // Through JSON, so a recording run sees what a replay does.
    const value = await scenario(...args);
    const json = value === undefined ? null : JSON.parse(JSON.stringify(value));
    const entries = recorder.recorded.get(file) ?? {};
    recorder.recorded.set(file, entries);
    entries[key] = json;
    return json;
  }
  const entries = fixture(file);
  if (!(key in entries))
    throw new Error(
      `No recorded classic answer for ${key}. Record it with: bun run --cwd packages/effect record:wire`,
    );
  return entries[key] as T;
}

/** A response a scenario captured with `captureResponse`. */
export type Captured = {
  status: number;
  headers: [string, string][];
  body: string;
};

/** The recorded answer to a request, as a `Response` again. */
export async function classicResponse(
  name: string,
  ...args: unknown[]
): Promise<Response> {
  const { status, headers, body } = await classic<Captured>(name, ...args);
  return new Response([204, 205, 304].includes(status) ? null : body, {
    status,
    headers,
  });
}
