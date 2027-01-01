/* oxlint-disable require-yield -- the handlers are generators because that is how the docs write them */
/**
 * Requests per second, and CPU time per request, of a Brick app next to its floors.
 *
 *   bun packages/core/bench/http.ts                       every server below
 *   bun packages/core/bench/http.ts brick bun             only these
 *   bun packages/core/bench/http.ts brick old="bun old.js"  and any program that serves the five requests on $PORT
 *
 * `brick-quiet-aot` is an executable of `brick build --compile`, so it needs `bun run build` first.
 *
 * Each server is one process, on one core. The rounds go through all of them in
 * turn, so a busy machine slows every row alike: compare rows, not runs.
 * CPU per request is steadier than requests per second on a desktop.
 * Env: ROUNDS (5), MS (2000) per measurement, CONNS (64), LOADERS (2).
 */
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Context, Effect } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { HELLO, POSTS } from "./data";

const POST_BODY = '{"name":"Ada","role":"admin"}';
const head = (line: string, more = "") =>
  `${line} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n${more}\r\n`;
/** The requests of Hyper's suite (tools/bench-techempower.ts), byte for byte in what a server reads of them. */
const REQUESTS = {
  plaintext: { raw: head("GET /plaintext"), pipeline: 16, body: HELLO },
  json: { raw: head("GET /json"), pipeline: 1, body: { message: HELLO } },
  params: {
    raw: head("GET /users/42?name=ada"),
    pipeline: 1,
    body: { id: "42", name: "ada" },
  },
  post: {
    raw:
      head(
        "POST /users",
        `Content-Type: application/json\r\nContent-Length: ${POST_BODY.length}\r\n`,
      ) + POST_BODY,
    pipeline: 1,
    body: { ok: true, name: "Ada", role: "admin" },
  },
  /** 50 rows with an object in each: what a check of the output costs shows here. */
  list: { raw: head("GET /posts"), pipeline: 1, body: { items: POSTS } },
} as const;
type RequestName = keyof typeof REQUESTS;

const brick = async (port: number) =>
  (await import("./app")).default.listen(port);

const nameOf = (url: string) => new URL(url).searchParams.get("name");
const created = ({ name, role }: any) => ({ ok: true, name, role });

/** What each name serves. `brick` is an app as a user writes it; the rest leave work out, to show what that work costs. */
const SERVERS: Record<string, (port: number) => unknown> = {
  brick,
  /** No request log, no docs. */
  "brick-quiet": brick,
  /** The most Bun can do: no validation, no ids. */
  bun: (port) =>
    Bun.serve({
      port,
      routes: {
        "/plaintext": { GET: () => new Response(HELLO) },
        "/json": { GET: () => Response.json({ message: HELLO }) },
        "/users/:id": {
          GET: (request) =>
            Response.json({ id: request.params.id, name: nameOf(request.url) }),
        },
        "/users": {
          POST: async (request) => Response.json(created(await request.json())),
        },
        "/posts": { GET: () => Response.json({ items: POSTS }) },
      },
    }),
  /** `bun`, with each handler a trivial Effect that `Effect.runPromise` runs. */
  "effect-run": (port) => {
    const run = (value: () => unknown) =>
      Effect.runPromise(
        Effect.map(Effect.sync(value), (it) => Response.json(it)),
      );
    Bun.serve({
      port,
      routes: {
        "/plaintext": {
          GET: () => Effect.runPromise(Effect.sync(() => new Response(HELLO))),
        },
        "/json": { GET: () => run(() => ({ message: HELLO })) },
        "/users/:id": {
          GET: (request) =>
            run(() => ({ id: request.params.id, name: nameOf(request.url) })),
        },
        "/users": {
          POST: async (request) => {
            const body = await request.json();
            return run(() => created(body));
          },
        },
        "/posts": { GET: () => run(() => ({ items: POSTS })) },
      },
    });
  },
  /** Effect's own router and nothing of Brick. */
  "effect-router": (port) => {
    const { handler } = HttpRouter.toWebHandler(
      HttpRouter.addAll([
        HttpRouter.route("GET", "/plaintext", HttpServerResponse.text(HELLO)),
        HttpRouter.route(
          "GET",
          "/json",
          Effect.sync(() => HttpServerResponse.jsonUnsafe({ message: HELLO })),
        ),
        HttpRouter.route(
          "GET",
          "/users/:id",
          Effect.gen(function* () {
            const { id } = yield* HttpRouter.params;
            const { name } = yield* HttpServerRequest.ParsedSearchParams;
            return HttpServerResponse.jsonUnsafe({ id, name });
          }),
        ),
        HttpRouter.route(
          "GET",
          "/posts",
          Effect.sync(() => HttpServerResponse.jsonUnsafe({ items: POSTS })),
        ),
        HttpRouter.route(
          "POST",
          "/users",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            return HttpServerResponse.jsonUnsafe(
              created(yield* Effect.orDie(request.json)),
            );
          }),
        ),
      ]),
      { disableLogger: true },
    );
    Bun.serve({
      port,
      fetch: (request) => handler(request, Context.empty() as never),
    });
  },
};

/** One response's length: a server answers a request with the same number of bytes each time, so the load only counts them. */
const frameOf = async (port: number, raw: string) => {
  let text = "";
  const end = Promise.withResolvers<void>();
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(_, chunk) {
        text += chunk.toString("latin1");
        const body = text.indexOf("\r\n\r\n") + 4;
        const length = /content-length: *(\d+)/i.exec(text)?.[1];
        if (body > 3 && text.length === body + Number(length)) end.resolve();
      },
    },
  });
  socket.write(raw);
  await end.promise;
  socket.end();
  return text.length;
};

const OK = Buffer.from("HTTP/1.1 200");

async function load(
  port: number,
  name: RequestName,
  ms: number,
  conns: number,
) {
  const { raw, pipeline } = REQUESTS[name];
  const batch = Buffer.from(raw.repeat(pipeline));
  const expected = (await frameOf(port, raw)) * pipeline;
  const phase = async (duration: number) => {
    let completed = 0;
    let errors = 0;
    const start = performance.now();
    const deadline = start + duration;
    await Promise.all(
      Array.from({ length: conns }, () => {
        const done = Promise.withResolvers<void>();
        let received = 0;
        void Bun.connect({
          hostname: "127.0.0.1",
          port,
          socket: {
            open: (socket) => void socket.write(batch),
            data(socket, chunk) {
              // A batch starts with a status line. Another status, or another length, is an error.
              if (received === 0 && OK.compare(chunk, 0, OK.length) !== 0)
                errors++;
              received += chunk.byteLength;
              if (received < expected) return;
              if (received > expected) errors++;
              received = 0;
              completed += pipeline;
              if (performance.now() < deadline) socket.write(batch);
              else {
                socket.end();
                done.resolve();
              }
            },
            close: () => done.resolve(),
          },
        });
        return done.promise;
      }),
    );
    return { completed, errors, seconds: (performance.now() - start) / 1000 };
  };
  await phase(ms / 4);
  const cpu = process.cpuUsage();
  const result = await phase(ms);
  const used = process.cpuUsage(cpu);
  return { ...result, cpuSeconds: (used.user + used.system) / 1e6 };
}

/** CPU seconds a process has used, to 10 ms. */
const cpuOf = async (pid: number) => {
  if (process.platform === "linux") {
    // `ps` gives whole seconds there. User and system time are the 14th and 15th field, in 10 ms; the 2nd is a name in brackets.
    const stat = await Bun.file(`/proc/${pid}/stat`).text();
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  }
  const text = await Bun.$`ps -o time= -p ${pid}`.text();
  return text
    .trim()
    .split(/[:-]/)
    .reduce((sum, part) => sum * 60 + Number(part), 0);
};

const check = async (port: number, server: string) => {
  for (const [name, path, init] of [
    ["plaintext", "/plaintext"],
    ["json", "/json"],
    ["params", "/users/42?name=ada"],
    [
      "post",
      "/users",
      {
        method: "POST",
        body: POST_BODY,
        headers: { "content-type": "application/json" },
      },
    ],
    ["list", "/posts"],
  ] as [RequestName, string, RequestInit?][]) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
    const text = await response.text();
    const { body } = REQUESTS[name];
    if (
      response.status !== 200 ||
      !Bun.deepEquals(typeof body === "string" ? text : JSON.parse(text), body)
    )
      throw new Error(`${server} ${name}: ${response.status} ${text}`);
  }
};

const AOT = "brick-quiet-aot";
const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[values.length >> 1]!;

/** The app of `brick-quiet`, as an executable of `brick build --compile`. It reads the built packages: run `bun run build` first. */
async function compiled() {
  const outdir = join(tmpdir(), `brick-bench-${process.pid}`);
  const cli = join(import.meta.dir, "../../cli/bin/brick.js");
  process.on("exit", () => rmSync(outdir, { recursive: true, force: true }));
  await Bun.$`${process.execPath} ${cli} build bench/app.ts --compile --outdir ${outdir}`
    .cwd(dirname(import.meta.dir))
    .quiet();
  return join(outdir, "server");
}

async function main(chosen: string[]) {
  const env = (name: string, fallback: number) =>
    Number(process.env[name] ?? fallback);
  const rounds = env("ROUNDS", 5);
  const ms = env("MS", 2000);
  const conns = env("CONNS", 64);
  const loaders = env("LOADERS", 2);
  const self = [process.execPath, import.meta.path];
  const started: Bun.Subprocess[] = [];
  process.on("exit", () => started.forEach((it) => it.kill()));
  const servers = await Promise.all(
    (chosen.length ? chosen : [...Object.keys(SERVERS), AOT]).map(
      async (arg) => {
        const at = arg.indexOf("=");
        const name = at < 0 ? arg : arg.slice(0, at);
        // Before the port is chosen, as another program could take it during the build.
        const executable = arg === AOT && (await compiled());
        const probe = Bun.serve({ port: 0, fetch: () => new Response() });
        const port = probe.port!;
        await probe.stop(true);
        const process_ = Bun.spawn(
          executable
            ? [executable]
            : at < 0
              ? [...self, "serve", name]
              : arg.slice(at + 1).split(" "),
          {
            env: {
              ...process.env,
              NODE_ENV: "production",
              PORT: String(port),
              ...(name.startsWith("brick-quiet") && { BENCH_QUIET: "1" }),
            },
            stdout: "ignore",
            stderr: "inherit",
          },
        );
        started.push(process_);
        for (let tries = 0; ; tries++) {
          const up = await fetch(`http://127.0.0.1:${port}/json`).catch(
            () => null,
          );
          if (up?.ok) break;
          if (tries > 100) throw new Error(`${name} did not start`);
          await Bun.sleep(100);
        }
        await check(port, name);
        return { name, port, process: process_ };
      },
    ),
  );
  type Sample = { rps: number; cpu: number; busy: number; loader: number };
  const samples = new Map<string, Sample[]>();
  let errors = 0;
  for (let round = 0; round < rounds; round++)
    for (const name of Object.keys(REQUESTS) as RequestName[])
      for (const server of servers) {
        const run = Array.from({ length: loaders }, () =>
          Bun.spawn(
            [
              ...self,
              "load",
              String(server.port),
              name,
              String(ms),
              String(Math.floor(conns / loaders)),
            ],
            { stdout: "pipe", stderr: "inherit" },
          ),
        );
        // The warmup is over after a quarter of `ms`: take the server's CPU inside the measured part.
        await Bun.sleep(ms / 4 + 250);
        const from = await cpuOf(server.process.pid);
        const start = performance.now();
        await Bun.sleep(ms * 0.75 - 250);
        const busy = (await cpuOf(server.process.pid)) - from;
        const window = (performance.now() - start) / 1000;
        const results = await Promise.all(
          run.map(
            async (loader) =>
              (await new Response(loader.stdout).json()) as Awaited<
                ReturnType<typeof load>
              >,
          ),
        );
        errors += results.reduce((sum, result) => sum + result.errors, 0);
        const rps = results.reduce(
          (sum, result) => sum + result.completed / result.seconds,
          0,
        );
        const key = `${server.name} ${name}`;
        const list = samples.get(key) ?? [];
        samples.set(key, list);
        list.push({
          rps,
          busy: busy / window,
          cpu: (busy / window / rps) * 1e6,
          loader: Math.max(
            ...results.map((result) => result.cpuSeconds / result.seconds),
          ),
        });
      }
  for (const server of servers) await check(server.port, server.name);
  const row = (cells: string[]) => console.log(`| ${cells.join(" | ")} |`);
  row(["server", ...Object.keys(REQUESTS)]);
  row(["---", ...Object.keys(REQUESTS).map(() => "---")]);
  for (const { name } of servers)
    row([
      name,
      ...Object.keys(REQUESTS).map((request) => {
        const list = samples.get(`${name} ${request}`)!;
        const of = (pick: (sample: Sample) => number) => list.map(pick);
        const rps = of((sample) => sample.rps);
        const k = (value: number) => `${(value / 1000).toFixed(1)}k`;
        return `${k(median(rps))} (${k(Math.min(...rps))}-${k(Math.max(...rps))}) ${median(of((sample) => sample.cpu)).toFixed(2)}µs, server ${Math.round(median(of((sample) => sample.busy)) * 100)}% loader ${Math.round(median(of((sample) => sample.loader)) * 100)}%`;
      }),
    ]);
  console.log(
    `\nmedian req/s (min-max), CPU µs per request, CPU of the server and of the busier load process. ${rounds} rounds of ${ms} ms, ${conns} connections, Bun ${Bun.version}, load average ${require("node:os").loadavg()[0].toFixed(1)}, ${errors} errors`,
  );
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "serve") await SERVERS[rest[0]!]!(Number(process.env.PORT));
else if (mode === "load") {
  const [port, name, ms, conns] = rest;
  console.log(
    JSON.stringify(
      await load(Number(port), name as RequestName, Number(ms), Number(conns)),
    ),
  );
  process.exit(0);
} else {
  await main(process.argv.slice(2));
  process.exit(0);
}
