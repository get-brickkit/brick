// Runs a learner's Brick app inside a Web Worker: transpile, evaluate, answer requests with app.fetch.
// The globals shim must evaluate before core does, so it stays the first import.
import "./shims/globals.js";
import * as core from "@brickkit/core";
import * as drizzle from "drizzle-orm";
import * as sqliteCore from "drizzle-orm/sqlite-core";
import * as effect from "effect";
import { transform } from "sucrase";
import * as checksLib from "../src/tutorial/checks";
import type {
  FromWorker,
  LearnerPath,
  LogLevel,
  Route,
  ToWorker,
} from "../src/tutorial/protocol";
import { routesFromOpenApi } from "./routes";

type Fetcher = (request: Request) => Promise<Response>;
interface RunningApp {
  readonly fetch: Fetcher;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly events?: { readonly start: () => Promise<void> };
}

const post = (message: FromWorker) => self.postMessage(message);

/** What a learner file may import. `effect/<Name>` is every namespace the barrel has. */
const sandbox: Record<string, unknown> = {
  "@brickkit/core": core,
  effect,
  "drizzle-orm": drizzle,
  "drizzle-orm/sqlite-core": sqliteCore,
  "@/tutorial/checks": checksLib,
};
for (const [name, value] of Object.entries(effect))
  if (/^[A-Z]/.test(name) && typeof value === "object")
    sandbox[`effect/${name}`] = value;

/** An error the page shows against a file and line. */
class LearnerError extends Error {
  constructor(
    message: string,
    readonly phase: "transpile" | "evaluate" | "start" | "check",
    readonly file?: LearnerPath,
    readonly line?: number,
  ) {
    super(message);
  }
}

const learnerFrame = /learner:\/\/\/(src\/[^\s:)]+\.ts):(\d+)/;

/** The learner's own frame in an error's stack, if there is one. */
function locate(error: unknown): { file?: LearnerPath; line?: number } {
  const match = learnerFrame.exec(String((error as Error)?.stack ?? ""));
  return match ? { file: match[1] as LearnerPath, line: Number(match[2]) } : {};
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function transpile(path: string, source: string): string {
  try {
    return transform(source, {
      transforms: ["typescript", "imports"],
      filePath: path,
      disableESTransforms: true,
    }).code;
  } catch (error) {
    // Sucrase ends its syntax errors with "(line:column)".
    const line = /\((\d+):\d+\)\s*$/.exec(messageOf(error))?.[1];
    throw new LearnerError(
      messageOf(error)
        .replace(/^Error transforming [^:]*: /, "")
        .replace(/\s*\(\d+:\d+\)\s*$/, ""),
      "transpile",
      path as LearnerPath,
      line ? Number(line) : undefined,
    );
  }
}

type Exports = Record<string, unknown>;

/** Evaluate CommonJS `code`. The wrapper stays on the first line, so line numbers match the source. */
function evaluate(
  path: string,
  code: string,
  require: (id: string) => unknown,
): Exports {
  const module = { exports: {} as Exports };
  // oxlint-disable-next-line no-eval -- the tutorial exists to run the learner's code
  const run = (0, eval)(
    `(function (require, module, exports) {${code}\n})\n//# sourceURL=learner:///${path}`,
  ) as (require: unknown, module: unknown, exports: unknown) => void;
  run(require, module, module.exports);
  return module.exports;
}

const dirname = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** Resolve `./x` against `from`'s folder: no `..` beyond src, no `.ts` suffix needed. */
function resolveRelative(from: string, id: string): string {
  const parts = dirname(from).split("/");
  for (const part of id.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

let current: RunningApp | undefined;
let quiet = false;
/** What the running app wrote to the console since it started, for checks to read. */
let logLines: string[] = [];
const maxLogLines = 500;

async function load(files: Readonly<Record<string, string>>): Promise<Route[]> {
  await current?.stop();
  current = undefined;
  logLines = [];
  const code: Record<string, string> = {};
  for (const [path, source] of Object.entries(files))
    code[path] = transpile(path, source);

  const cache = new Map<string, Exports>();
  const requireFrom =
    (from: string) =>
    (id: string): unknown => {
      if (Object.hasOwn(sandbox, id)) return sandbox[id];
      if (!id.startsWith("."))
        throw new Error(`Cannot import "${id}" in the tutorial`);
      const base = resolveRelative(from, id);
      const path = [base, `${base}.ts`, `${base}/index.ts`].find((candidate) =>
        Object.hasOwn(code, candidate),
      );
      if (!path) throw new Error(`Cannot find "${id}" imported from ${from}`);
      const cached = cache.get(path);
      if (cached) return cached;
      // Registered before it runs, so two files that import each other still load.
      const exports: Exports = {};
      cache.set(path, exports);
      const done = evaluate(path, code[path]!, requireFrom(path));
      // Every own property, so the hidden __esModule marker comes along and default imports work.
      return Object.defineProperties(
        exports,
        Object.getOwnPropertyDescriptors(done),
      );
    };

  let entry: Exports;
  try {
    entry = requireFrom("src/app.ts")("./app") as Exports;
  } catch (error) {
    throw new LearnerError(
      messageOf(error),
      "evaluate",
      locate(error).file,
      locate(error).line,
    );
  }
  const app = entry.default as RunningApp | undefined;
  if (typeof app?.fetch !== "function")
    throw new LearnerError(
      "src/app.ts must `export default Brick.App(...)`.",
      "evaluate",
      "src/app.ts",
    );
  try {
    // What `brick start` does: start the app, then event delivery and schedules.
    await app.start();
    await app.events?.start();
  } catch (error) {
    // Event delivery can fail after the app started: stop it, so nothing of it keeps running.
    await app.stop().catch(() => {});
    throw new LearnerError(
      messageOf(error),
      "start",
      locate(error).file,
      locate(error).line,
    );
  }
  current = app;
  // The page's own request for the route list is not the learner's to read in the console.
  quiet = true;
  try {
    return routesFromOpenApi((await send("GET", "/openapi.json")).body);
  } finally {
    quiet = false;
  }
}

interface Sent {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly text: string;
  readonly body: unknown;
  readonly ms: number;
}

async function send(
  method: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
  body?: string,
): Promise<Sent> {
  if (!current) throw new Error("Nothing is loaded yet.");
  const started = performance.now();
  const response = await current.fetch(
    new Request(`http://tutorial.local${path}`, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : body,
    }),
  );
  const text = await response.text();
  let parsed: unknown = text;
  if (response.headers.get("content-type")?.includes("json") && text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep the text
    }
  }
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    text,
    body: parsed,
    ms: performance.now() - started,
  };
}

async function check(source: string) {
  let list: readonly checksLib.Check[];
  try {
    const module = evaluate(
      "checks.ts",
      transpile("checks.ts", source),
      (id) => {
        if (Object.hasOwn(sandbox, id)) return sandbox[id];
        throw new Error(`Cannot import "${id}" in checks`);
      },
    );
    list = module.default as readonly checksLib.Check[];
  } catch (error) {
    throw new LearnerError(messageOf(error), "check");
  }
  const api: checksLib.Api = {
    async request(method, path, body, headers = {}) {
      const reply = await send(
        method,
        path,
        {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body === undefined ? undefined : JSON.stringify(body),
      );
      return {
        request: `${method} ${path}`,
        status: reply.status,
        headers: reply.headers,
        body: reply.body,
      };
    },
    get: (path, headers) => api.request("GET", path, undefined, headers),
    post: (path, body, headers) => api.request("POST", path, body, headers),
    logs: () => [...logLines],
  };
  return checksLib.runChecks(list, api);
}

for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    if (quiet) return;
    original(...args);
    const message = args.map(format).join(" ");
    logLines.push(message);
    if (logLines.length > maxLogLines) logLines.shift();
    post({ type: "log", level: level as LogLevel, message });
  };
}

function format(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

self.onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  const fail = (error: unknown, fallback: "fetch" | "check") =>
    post(
      error instanceof LearnerError
        ? {
            id: data.id,
            type: "error",
            phase: error.phase,
            file: error.file,
            line: error.line,
            message: error.message,
          }
        : {
            id: data.id,
            type: "error",
            phase: fallback,
            message: messageOf(error),
          },
    );
  switch (data.type) {
    case "load":
      try {
        post({ id: data.id, type: "loaded", routes: await load(data.files) });
      } catch (error) {
        fail(error, "check");
      }
      return;
    case "fetch":
      try {
        const { status, headers, text, ms } = await send(
          data.method,
          data.path,
          data.headers,
          data.body,
        );
        post({
          id: data.id,
          type: "response",
          status,
          headers,
          body: text,
          ms,
        });
      } catch (error) {
        fail(error, "fetch");
      }
      return;
    case "check":
      try {
        post({
          id: data.id,
          type: "checked",
          results: await check(data.checks),
        });
      } catch (error) {
        fail(error, "check");
      }
  }
};
post({ type: "ready" });
