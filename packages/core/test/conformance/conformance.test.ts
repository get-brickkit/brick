// One suite against each server, over the network: Bun, and every Node of `BRICK_NODES` (paths, separated like `PATH`;
// by default the `node` on `PATH`). `BRICK_NODES_REQUIRED=22,24,26` fails it when one of those majors is missing.
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { recorded, recordedResponse } from "../recorded";
import { requireService } from "../helpers";
import { script as crudScript, scriptAnswer } from "../crud-wire-shared";
import {
  script as resourceScript,
  selectAudit,
  selectOutbox,
  stepAnswer,
} from "../resource-wire-shared";
import { closed, upgradeStatus } from "../socket-helpers";
import {
  APP,
  EVIL,
  LIMIT,
  askForm,
  askNotJson,
  bodies,
  errorKinds,
  limitAnswer,
  limitRequest,
  observeRawSockets,
  observeSocketFailure,
  seenHttp,
} from "../wire-shared";

// Processes are started and limits of seconds are waited for, so no `--timeout` is needed.
setDefaultTimeout(60_000);

const here = import.meta.dir;
const work = mkdtempSync(join(tmpdir(), "brick-conformance-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
// Bun would map `#brick-platform` and `@brickkit/core` of the built files to the sources by the repository's `paths`.
writeFileSync(join(work, "tsconfig.json"), "{}");
const bun = [
  process.execPath,
  `--tsconfig-override=${join(work, "tsconfig.json")}`,
];

interface Runtime {
  readonly name: string;
  readonly command: string[];
  /** A Node, which binds a port and loads its libraries after `listen` returned. */
  readonly node?: string;
  /** The server's script. */
  readonly entry: string;
}

const versionOf = (node: string) =>
  Bun.spawnSync([node, "-v"]).stdout.toString().trim().slice(1);
const nodes = (
  process.env.BRICK_NODES?.split(delimiter) ?? [Bun.which("node") ?? ""]
)
  .filter(Boolean)
  .map((path) => ({ path, version: versionOf(path) }));
const usable = nodes.filter(({ version }) => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 19);
});
const majors = usable.map(({ version }) => version.split(".")[0]!);
const missing = (process.env.BRICK_NODES_REQUIRED ?? "")
  .split(",")
  .filter((major) => major && !majors.includes(major));
for (const major of ["22", "24", "26"])
  if (!majors.includes(major))
    console.warn(`[conformance] Node ${major} is not run: no such node.`);

// Bundled for Node, as a bundler that targets it does, and run on Bun.
const bundle = await Bun.build({
  entrypoints: [join(here, "app.mjs")],
  target: "node",
  outdir: work,
  tsconfig: join(work, "tsconfig.json"),
});
const nodeRuntimes: Runtime[] = usable.map(({ path, version }) => ({
  name: `node ${version}`,
  command: [path],
  node: path,
  entry: "app.mjs",
}));
const bunRuntime: Runtime = { name: "bun", command: bun, entry: "app.mjs" };
const runtimes: Runtime[] = [
  bunRuntime,
  { name: "node build on bun", command: bun, entry: join(work, "app.js") },
  ...nodeRuntimes,
];

test("every required Node is here", () => expect(missing).toEqual([]));
test("the app bundles for Node", () => expect(bundle.success).toBe(true));

const databaseUrl = requireService("TEST_DATABASE_URL", "conformance CRUD");

/** Reads a child's output line by line. */
function lines(stream: ReadableStream<Uint8Array>) {
  const reader = stream
    .pipeThrough(
      new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>,
    )
    .getReader();
  let buffered = "";
  return async (): Promise<string | undefined> => {
    while (!buffered.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) return undefined;
      buffered += value;
    }
    const at = buffered.indexOf("\n");
    const line = buffered.slice(0, at);
    buffered = buffered.slice(at + 1);
    return line;
  };
}

function start(command: string[], args: string[], env: object = {}) {
  const child = Bun.spawn([...command, ...args], {
    cwd: here,
    env: { ...process.env, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const errors = new Response(child.stderr).text();
  return {
    child,
    errors,
    line: lines(child.stdout),
    /** Also when an assertion fails. */
    async [Symbol.asyncDispose]() {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

/** Starts `app.mjs`, and reads the ports of its apps. */
async function serverOf(
  runtime: Runtime,
  env: Record<string, string> = {},
  tries = 3,
): Promise<ReturnType<typeof start> & { ports: Record<string, number> }> {
  const server = start(runtime.command, [runtime.entry], env);
  const first = await server.line();
  if (!first) {
    const errors = await server.errors;
    // Another program took a port just before one of the apps did, which on Node ends that app.
    if (tries > 1 && errors.includes("already in use"))
      return serverOf(runtime, env, tries - 1);
    throw new Error(`the server ended: ${errors}`);
  }
  const { ports } = JSON.parse(first) as { ports: Record<string, number> };
  return { ...server, ports };
}

/** Writes `text` to a connection of its own, and resolves to what came back once it closed, held `until` or `ms` passed. */
function exchange(
  port: number,
  text: string,
  {
    ms = 5000,
    later,
    until,
  }: { ms?: number; later?: [number, string]; until?: string } = {},
) {
  return new Promise<{ text: string; closed: boolean }>((resolve) => {
    let got = "";
    let done = false;
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(text);
      if (later) setTimeout(() => socket.write(later[1]), later[0]);
    });
    const finish = (closed: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ text: got, closed });
    };
    const timer = setTimeout(() => finish(false), ms);
    socket.on("data", (data) => {
      got += data;
      if (until && got.includes(until)) finish(false);
    });
    socket.on("error", () => {});
    socket.on("close", () => finish(true));
  });
}
const statusOf = (text: string) => Number(text.split(" ")[1]);
const head = (line: string, headers: Record<string, string | number> = {}) =>
  `${line} HTTP/1.1\r\nhost: localhost\r\n${Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("")}\r\n`;
const upgradeHeaders = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
};

/** The frames of a socket, to wait for one. */
function frames(ws: WebSocket) {
  const got: any[] = [];
  const waiting = new Set<() => void>();
  ws.addEventListener("message", ({ data }) => {
    got.push(JSON.parse(String(data)));
    for (const wake of waiting) wake();
  });
  return (match: (frame: any) => boolean) =>
    new Promise<any>((resolve, reject) => {
      const look = () => {
        const found = got.find(match);
        if (!found) return;
        waiting.delete(look);
        clearTimeout(timer);
        resolve(found);
      };
      const timer = setTimeout(
        () => reject(new Error(`no such frame in ${JSON.stringify(got)}`)),
        4000,
      );
      waiting.add(look);
      look();
    });
}

describe.each(runtimes)("conformance: $name", (runtime) => {
  let ports: Record<string, number>;
  let server: Awaited<ReturnType<typeof serverOf>>;
  const database = `conformance_${crypto.randomUUID().replaceAll("-", "")}`;
  let admin: InstanceType<typeof Bun.SQL> | undefined;
  let rows: InstanceType<typeof Bun.SQL> | undefined;

  beforeAll(async () => {
    const env: Record<string, string> = {};
    if (databaseUrl) {
      admin = new Bun.SQL(databaseUrl);
      await admin.unsafe(`create database ${database}`);
      const url = new URL(databaseUrl);
      url.pathname = `/${database}`;
      env.CONFORMANCE_DATABASE_URL = url.href;
      rows = new Bun.SQL(url.href);
    }
    server = await serverOf(runtime, env);
    ({ ports } = server);
  }, 60_000);

  afterAll(async () => {
    server?.child.kill();
    await server?.child.exited;
    await rows?.end();
    await admin?.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.end();
  });

  const base = (app: string) => `http://localhost:${ports[app]}`;
  const fetcher =
    (app: string) => (path: string | URL | Request, init?: RequestInit) =>
      fetch(`${base(app)}${path as string}`, init);
  /** Sends a request of `wire.test.ts`, made for a handler, over the network. */
  const send = async (app: string, request: Request, streamed = false) => {
    const { pathname, search } = new URL(request.url);
    return fetch(`${base(app)}${pathname}${search}`, {
      method: request.method,
      headers: request.headers,
      ...(request.body && {
        body: streamed ? request.body : await request.arrayBuffer(),
        duplex: "half",
      }),
    } as RequestInit);
  };

  test("the HTTP surface answers as 0.16: CORS, 404, docs, a raw endpoint, multipart", async () => {
    const requests: (() => Request)[] = [];
    const get = (path: string, init?: RequestInit) => () =>
      new Request(`http://localhost${path}`, init);
    for (const origin of [APP, EVIL])
      requests.push(
        get("/p/hello", { headers: { origin } }),
        get("/api/files/upload", {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type",
          },
        }),
      );
    requests.push(get("/nope", { headers: { origin: APP } }));
    for (const [method, path] of [
      ["GET", "/nope"],
      ["POST", "/api/nope"],
      ["GET", "/api/files/upload"],
      ["DELETE", "/api/files/upload"],
      ["POST", "/api/files/upload/extra"],
    ] as const)
      requests.push(get(path, { method }));
    for (const path of [
      "/api-docs",
      "/ui",
      "/reference",
      "/p/hello",
      "/p/nope",
    ])
      requests.push(get(path));
    for (const file of [
      new File(["hello"], "a.txt"),
      new File(["x".repeat(17)], "big.txt"),
      undefined,
    ])
      requests.push(() => {
        const body = new FormData();
        if (file) body.append("file", file);
        body.append("copies", "2");
        return new Request("http://localhost/api/files/upload", {
          method: "POST",
          body,
        });
      });
    for (const request of requests) {
      const made = request();
      expect([
        made.method,
        made.url,
        await seenHttp(await send("http", made)),
      ]).toEqual([
        made.method,
        made.url,
        await seenHttp(await recordedResponse("wire/http", request())),
      ]);
    }
    // A declared length over the limit is refused before any of the body.
    const declared = new Request("http://localhost/api/files/upload", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": String(2 * 1024 * 1024),
      },
      body: "never read",
    });
    const frozen = await recordedResponse("wire/http", declared);
    const answer = await exchange(
      ports.http!,
      head("POST /api/files/upload", {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": 2 * 1024 * 1024,
        connection: "close",
      }) + "never read",
    );
    expect(statusOf(answer.text)).toBe(frozen.status);
    const spec = await (await fetch(`${base("http")}/spec.json`)).json();
    // The test server's own.
    delete spec.paths["/who"];
    expect(Object.keys(spec.paths).sort()).toEqual(
      Object.keys(
        (
          await (
            await recordedResponse(
              "wire/http",
              new Request("http://localhost/spec.json"),
            )
          ).json()
        ).paths,
      ).sort(),
    );
  });

  test("a refused call answers as 0.16, with the caller's ids", async () => {
    for (const [action, headers] of [
      ["secret", {}],
      ["admin", { authorization: "u1" }],
      ["secret", { authorization: "u1" }],
      ["admin", { authorization: "u1", "x-role": "admin" }],
    ] as [string, Record<string, string>][]) {
      const request = () =>
        new Request(`http://localhost/api/orders/${action}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-trace-id": "tr_client",
            "x-request-id": "req_client",
            ...headers,
          },
          body: "{}",
        });
      const seen = async (response: Response) => {
        const text = await response.text();
        return {
          status: response.status,
          ids: [
            response.headers.get("x-trace-id"),
            response.headers.get("x-request-id"),
          ],
          // The message of a middleware's refusal is the app's own.
          body:
            response.status === 401
              ? { ...JSON.parse(text), message: "" }
              : text,
        };
      };
      expect(await seen(await send("denied", request()))).toEqual(
        await seen(await recordedResponse("wire/denied", request())),
      );
    }
  });

  test("a body is read as 0.16 read it", async () => {
    for (const path of [
      "/api/probe/go",
      "/api/probe/opt",
      "/raw",
      "/api/probe/noin",
    ])
      for (const type of ["application/json", "Application/JSON"])
        for (const body of [undefined, ""]) {
          const response = await fetch(`${base("probe")}${path}`, {
            method: "POST",
            headers: { "content-type": type },
            ...(body === undefined ? {} : { body }),
          });
          const { requestId: _, ...answer } = await response
            .json()
            .catch(() => ({}));
          expect([
            path,
            type,
            body,
            { status: response.status, body: answer },
          ]).toEqual([
            path,
            type,
            body,
            await recorded("wire/body", path, type, body ?? null, "http"),
          ]);
        }
    for (const path of ["/api/probe/go", "/api/probe/opt", "/raw"])
      for (const [name, type, body] of bodies) {
        // Over a connection an empty body is none, which the cases above hold.
        if (body === "") continue;
        const response = await fetch(`${base("probe")}${path}`, {
          method: "POST",
          headers: type ? { "content-type": type } : {},
          body: new TextEncoder().encode(body),
        });
        const { requestId: _, ...answer } = await response
          .json()
          .catch(() => ({}));
        expect([path, name, { status: response.status, body: answer }]).toEqual(
          [
            path,
            name,
            await recorded("wire/body", path, type ?? null, body, "handle"),
          ],
        );
      }
    for (const path of ["/api/probe/go", "/raw"])
      expect(await askNotJson(fetcher("probe"), path)).toEqual(
        await recorded("wire/not-json", path),
      );
    for (const body of ["a=x&a=y", "a=x"]) {
      const frozen = await recorded("wire/body-form", body);
      const current = await askForm(fetcher("probe"), body);
      expect(current.status).toBe(frozen.status);
      expect(current.input).toMatchObject(frozen.input);
    }
  });

  test("a body over its limit answers as 0.16, declared and chunked", async () => {
    for (const path of ["/raw", "/api/hooks/signed"])
      for (const size of [LIMIT - 1, LIMIT, LIMIT + 1, LIMIT * 50])
        for (const streamed of [false, true])
          expect([
            path,
            size,
            streamed,
            await limitAnswer(
              await send("limit", limitRequest(path, size, streamed), streamed),
            ),
          ]).toEqual([
            path,
            size,
            streamed,
            await recorded(
              "wire/body-limit",
              limitRequest(path, size, streamed),
            ),
          ]);
  });

  test("a thrown value answers as 0.16", async () => {
    for (const kind of Object.keys(errorKinds())) {
      const { throw: expected } = await recorded("wire/errors", kind);
      for (const form of ["sync", "promise", "die", "fail"]) {
        const response = await fetch(
          `${base("errors")}/api/errs/${kind}-${form}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          },
        );
        const { requestId: _, ...body } = await response.json();
        expect([kind, form, { status: response.status, body }]).toEqual([
          kind,
          form,
          expected.answered,
        ]);
      }
    }
  });

  test("raw sockets send the frames, close codes and statuses of 0.16, and drain", async () => {
    let draining = false;
    let stopped: Promise<unknown> | undefined;
    const remote = {
      listen() {},
      server: { port: ports.raw },
      rawSockets: () => ({ draining }),
      stop: () =>
        (stopped ??= (async () => {
          server.child.stdin.write("raw\n");
          server.child.stdin.flush();
          expect(await server.line()).toBe("draining raw");
          draining = true;
          expect(await server.line()).toBe("stopped raw");
        })()),
    };
    expect(await observeRawSockets(remote as never)).toEqual(
      await recorded("wire/raw-sockets"),
    );
  }, 20_000);

  test("a socket handler that fails answers as 0.16", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const current = await observeSocketFailure({
      listen() {},
      server: { port: ports.failure },
    } as never);
    log.mockRestore();
    const frozen = await recorded("wire/socket-failure");
    expect([current.code, current.status]).toEqual([
      frozen.code,
      frozen.status,
    ]);
  });

  test.skipIf(!databaseUrl)(
    "CRUD, record actions and commands answer as 0.16",
    async () => {
      const call = async (
        app: string,
        path: string,
        method: string,
        body?: unknown,
        user?: string,
      ) =>
        fetch(`${base(app)}${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            ...(user && { "x-user": user }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      // Postgres gives rows that no `orderBy` sorts back as they lie, and SQLite, which recorded them, by id.
      const byId = (value: any): any =>
        Array.isArray(value)
          ? [...value].sort((a, b) => a.id - b.id).map(byId)
          : value && typeof value === "object"
            ? Object.fromEntries(
                Object.entries(value).map(([k, v]) => [k, byId(v)]),
              )
            : value;
      const crud = await recorded<unknown[]>("crud/script");
      for (const [index, [method, path, body]] of crudScript.entries()) {
        const answer = await scriptAnswer(
          await call("db", `/api/blog/article${path}`, method, body),
        );
        const { orderBy, offset } = (body ?? {}) as Record<string, unknown>;
        const frozen = crud[index] as typeof answer;
        // Which rows an unsorted page holds is the database's choice.
        if (offset !== undefined && !orderBy)
          expect([method, path, answer.status]).toEqual([
            method,
            path,
            frozen.status,
          ]);
        else
          expect([method, path, orderBy ? answer : byId(answer)]).toEqual([
            method,
            path,
            (orderBy ? frozen : byId(frozen)) as never,
          ]);
      }
      const resource = await recorded<any>("resource/script");
      for (const [
        index,
        [method, path, user, body],
      ] of resourceScript.entries())
        expect([
          method,
          path,
          await stepAnswer(
            await call("db", `/api/shop/order${path}`, method, body, user),
          ),
        ]).toEqual([method, path, resource.answers[index]]);
      // The CRUD script of the other service wrote its events too.
      const of = async (query: string): Promise<any[]> =>
        ((await rows!.unsafe(query)) as any[]).map((row) => ({ ...row }));
      expect(
        (await of(selectOutbox))
          .filter((row) => !row.name.startsWith("article."))
          .map((row) => ({
            ...row,
            payload:
              typeof row.payload === "string"
                ? JSON.parse(row.payload)
                : row.payload,
          })),
      ).toEqual(resource.outbox);
      expect(
        (await of(selectAudit)).filter((row) => row.resource !== "article"),
      ).toEqual(resource.audit);
    },
    30_000,
  );

  const open = (token?: string, protocols: string[] = [], headers = {}) => {
    const ws = new WebSocket(`ws://localhost:${ports.live}/api/shop/live`, {
      protocols: [
        "brick.v1",
        ...(token ? [`brick.token.${token}`] : []),
        ...protocols,
      ],
      headers,
    } as never);
    const next = frames(ws);
    const opened = new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("refused"));
    });
    const say = (event: string, data: unknown) =>
      ws.send(JSON.stringify({ event, data }));
    return { ws, next, opened, say };
  };
  const action = (name: string, body: unknown) =>
    fetch(`${base("live")}/api/shop/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const ordered = (id: string) => (frame: any) =>
    frame.event === "ordered" && JSON.stringify(frame.data).includes(id);

  test("a typed socket: rooms, an emit from a listener, replay and kick", async () => {
    const first = open("u1");
    await first.opened;
    expect(first.ws.protocol).toBe("brick.v1");
    // It is in its own room once the server says so.
    await first.next((f) => f.data?.assigned);
    first.say("ping", null);
    await first.next(
      (frame) =>
        JSON.stringify(frame).includes("u1") && frame.event !== "$join",
    );
    first.say("$join", { room: "doc:closed" });
    expect(
      (
        await first.next(
          (f) => f.event === "$join" && f.data.room === "doc:closed",
        )
      ).data.ok,
    ).toBe(false);
    first.say("$join", { room: "doc:orders" });
    const joined = await first.next(
      (f) => f.event === "$join" && f.data.room === "doc:orders",
    );
    expect(joined.data).toMatchObject({ ok: true });
    expect((await action("order", { id: "one" })).status).toBe(200);
    const seen = await first.next(ordered("one"));
    const seq = seen.seq ?? seen.data.seq;
    expect(seq).toBeString();
    first.ws.close();
    await action("order", { id: "two" });
    await Bun.sleep(300);
    const again = open("u1");
    await again.opened;
    again.say("$join", { room: "doc:orders", since: seq });
    await again.next(ordered("two"));
    const forged = open("u1");
    await forged.opened;
    forged.say("$join", {
      room: "doc:orders",
      since: `${seq.split(".")[0]}.${"A".repeat(22)}`,
    });
    await forged.next((f) => f.event === "$gap");
    await action("kick", { room: "doc:orders" });
    expect((await again.next((f) => f.event === "$left")).data).toEqual({
      room: "doc:orders",
      reason: "bye",
    });
    again.ws.close();
    forged.ws.close();
  });

  test.skipIf(!databaseUrl)(
    "an action's event reaches a socket through its listener",
    async () => {
      const ws = new WebSocket(`ws://localhost:${ports.db}/api/shop/feed`);
      const next = frames(ws);
      await new Promise((resolve) => (ws.onopen = resolve));
      await Bun.sleep(100);
      const call = (path: string, body: unknown) =>
        fetch(`${base("db")}/api/shop/order${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-user": "eve" },
          body: JSON.stringify(body),
        }).then((response) => response.json());
      const { id } = await call("", { owner: "eve", status: "paid" });
      await call(`/${id}/ship`, {});
      expect((await next((f) => f.event === "shipped")).data).toBe(id);
      ws.close();
    },
  );

  test("a typed socket refuses as it does on Bun", async () => {
    const refused = open(undefined, ["brick.refused"]);
    const code = closed(refused.ws);
    await refused.opened;
    expect(refused.ws.protocol).toBe("brick.refused");
    expect(await code).toBe(4401);
    const url = `${base("live")}/api/shop/live`;
    expect(await upgradeStatus(url)).toBe(403);
    expect(
      await upgradeStatus(url, {
        authorization: "Bearer u1",
        origin: "https://evil.example.com",
      }),
    ).toBe(403);
    for (const [frame, expected] of [
      ["x".repeat(64 * 1024 + 1), 1009],
      [new Uint8Array([1]), 1003],
      ["{not json", 1007],
      ['{"nope":1}', 1008],
    ] as const) {
      const socket = open("u1");
      await socket.opened;
      const ended = new Promise<CloseEvent>((resolve) =>
        socket.ws.addEventListener("close", resolve),
      );
      socket.ws.send(frame);
      const { code, reason } = await ended;
      expect(code).toBe(expected);
      // The server's own refusal of a frame over its limit, worded as Bun words it.
      if (code === 1009) expect(reason).toBe("Received too big message");
    }
    // A handshake that no server takes: the app's answer, not the one of the server's library.
    const bad = await fetch(url, {
      headers: {
        ...upgradeHeaders,
        "sec-websocket-key": "short",
        authorization: "Bearer u1",
      },
    });
    expect([bad.status, await bad.text()]).toEqual([
      400,
      "Socket upgrade failed",
    ]);
    // A refused upgrade leaves no open socket: Bun keeps it as an HTTP connection, Node closes it.
    const answer = await exchange(
      ports.live!,
      head("GET /api/shop/live", upgradeHeaders),
      { ms: 1000 },
    );
    expect([statusOf(answer.text), answer.closed]).toEqual([
      403,
      !!runtime.node,
    ]);
    const elsewhere = await exchange(
      ports.live!,
      head("GET /api/shop/nope", upgradeHeaders),
      { ms: 1000 },
    );
    expect(statusOf(elsewhere.text)).toBe(404);
  });

  test("a client that does not read is dropped", async () => {
    const socket = connect(ports.live!, "127.0.0.1");
    let received = 0;
    const ended = new Promise<void>((resolve) =>
      socket.on("close", () => resolve()),
    );
    const send = (frame: object) => {
      const payload = Buffer.from(JSON.stringify(frame));
      // A masked text frame, with a mask of zeros.
      socket.write(
        Buffer.concat([
          Buffer.from([0x81, 0x80 | payload.length, 0, 0, 0, 0]),
          payload,
        ]),
      );
    };
    socket.on("error", () => {});
    socket.on("data", (data) => (received += data.length));
    socket.write(
      head("GET /api/shop/live", {
        ...upgradeHeaders,
        authorization: "Bearer u9",
      }),
    );
    await Bun.sleep(300);
    send({ event: "$join", data: { room: "doc:flood" } });
    await Bun.sleep(300);
    socket.pause();
    send({ event: "fill", data: 600 });
    await Bun.sleep(1500);
    socket.resume();
    await ended;
    expect(received).toBeLessThan(600 * 60_000);
    expect((await fetch(`${base("live")}/_health`)).status).toBe(200);
  }, 20_000);

  test("no header changes the address of the peer", async () => {
    const statuses = [];
    for (const address of ["1.1.1.1", "2.2.2.2", "3.3.3.3"])
      statuses.push(
        (
          await fetch(`${base("live")}/api/shop/limited`, {
            headers: { "x-forwarded-for": address, "x-real-ip": address },
          })
        ).status,
      );
    expect(statuses).toEqual([200, 200, 429]);
  });

  test("cookies, a stream that the client leaves, an upload and an Upgrade that is no WebSocket", async () => {
    expect(
      (await fetch(`${base("live")}/cookies`)).headers.getSetCookie(),
    ).toEqual([
      "a=1; Path=/; HttpOnly",
      "b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT",
    ]);
    const leaving = new AbortController();
    const ticks = await fetch(`${base("live")}/ticks`, {
      signal: leaving.signal,
    });
    const reader = ticks.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("tick");
    leaving.abort();
    let left = 0;
    for (let tries = 0; tries < 100 && !left; tries++) {
      await Bun.sleep(20);
      left = await (await fetch(`${base("live")}/api/shop/left`)).json();
    }
    expect(left).toBe(1);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const upload = await fetch(`${base("live")}/upload`, {
      method: "POST",
      duplex: "half",
      body: new ReadableStream({
        pull: (c) => (sent++ < 8 ? c.enqueue(chunk) : c.close()),
      }),
    } as RequestInit);
    expect(await upload.json()).toEqual({ bytes: 8 * 1024 * 1024 });
    const h2c = await exchange(
      ports.live!,
      head("POST /echo", {
        connection: "Upgrade",
        upgrade: "h2c",
        "content-type": "application/json",
        "content-length": 7,
      }) + '{"a":1}',
      { until: '{"body":{"a":1}}' },
    );
    expect([statusOf(h2c.text), h2c.text.includes('{"body":{"a":1}}')]).toEqual(
      [200, true],
    );
    const empty = await fetch(`${base("live")}/bodiless`, {
      method: "POST",
      body: "",
    });
    expect(await empty.json()).toEqual({ bodiless: true });
  });

  /** What a connection gets for `path`, with a second answer behind it. */
  const answered = async (path: string) => {
    const { text } = await exchange(
      ports.live!,
      get(path) + get("/bodiless-status?status=200"),
      { until: "<text>", ms: 2000 },
    );
    const [first, second] = answersOf(text);
    return [path, first?.status, first?.body, second?.body];
  };
  test("an action whose status has no body answers without one", async () => {
    for (const [path, status] of [
      ["/api/shop/status-204", 204],
      ["/api/shop/status-205", 205],
      ["/api/shop/changed-204", 204],
      ["/api/shop/changed-205", 205],
      ["/api/shop/changed-304", 304],
    ] as const)
      expect(await answered(path)).toEqual([path, status, "", "<text>"]);
  });
  test("an endpoint or a middleware whose status has no body answers without one", async () => {
    for (const route of ["/bodiless-status", "/early"])
      for (const status of [204, 205, 304]) {
        const path = `${route}?status=${status}`;
        expect(await answered(path)).toEqual([path, status, "", "<text>"]);
      }
  });

  test("a body over 128 MiB is refused, declared or chunked", async () => {
    const declared = await exchange(
      ports.live!,
      head("POST /echo", { "content-length": 129 * 1024 * 1024 }) + "abc",
    );
    expect([statusOf(declared.text), declared.closed]).toEqual([413, true]);
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const chunked = await fetch(`${base("live")}/echo`, {
      method: "POST",
      duplex: "half",
      body: new ReadableStream({
        pull: (c) => (sent++ < 130 ? c.enqueue(chunk) : c.close()),
      }),
    } as RequestInit).then(
      (response) => response.status,
      // The server may close before the client read the answer.
      () => 413,
    );
    expect(chunked).toBe(413);
  }, 30_000);

  test("an app without sockets answers an upgrade request as any other", async () => {
    const answer = await exchange(
      ports.hosted!,
      head("GET /_health", upgradeHeaders),
      { until: "\r\n\r\n" },
    );
    expect(statusOf(answer.text)).toBe(200);
  });

  test("a server made by createServer serves", async () => {
    const response = await fetch(`${base("hosted")}/api/hosted/go`, {
      method: "POST",
    });
    expect([response.status, await response.text()]).toEqual([200, "ok"]);
  });

  test("a request waits for the app to be ready", async () => {
    await using slow = start(runtime.command, ["listen.mjs", "slow"]);
    const port = Number((await slow.line())!.split(" ")[1]);
    const response = await fetch(`http://localhost:${port}/api/one/read`);
    expect(await response.text()).toBe("ready");
    slow.child.kill("SIGTERM");
    expect(await slow.child.exited).toBe(0);
  });

  test("a port that is taken ends the process with what Bun says", async () => {
    await using holder = start(runtime.command, ["listen.mjs", "hold"]);
    const port = (await holder.line())!.split(" ")[1]!;
    const text = `Brick: port ${port} is already in use. Stop what listens on it, or use another one: set PORT, or pass --port to the brick command.`;
    await using taken = start(runtime.command, ["listen.mjs", "taken", port]);
    expect(await taken.child.exited).toBe(1);
    expect(await taken.errors).toContain(text);
    if (runtime.node) {
      await using awaited = start(runtime.command, [
        "listen.mjs",
        "taken-awaited",
        port,
      ]);
      await awaited.line();
      expect(await awaited.line()).toBe(`start: ${text}`);
      expect(await awaited.child.exited).toBe(1);
      await using served = start(runtime.command, [
        "listen.mjs",
        "taken-served",
        port,
      ]);
      expect(await served.line()).toBe(`serve: ${text}`);
      expect(await served.child.exited).toBe(1);
    }
  }, 20_000);

  test.skipIf(!runtime.node)(
    "without @effect/platform-node, listen says to install it",
    async () => {
      await using without = start(
        [runtime.node!, "--import", join(here, "no-platform-node.mjs")],
        ["listen.mjs", "missing"],
      );
      expect(await without.child.exited).toBe(1);
      expect(await without.errors).toContain(
        "npm install @effect/platform-node",
      );
    },
  );

  // Last: it stops the server.
  test("SIGTERM through app.stop() closes every connection, and the process ends", async () => {
    const socket = open("u1");
    await socket.opened;
    const code = closed(socket.ws);
    // Linux hands Bun a connection with its first byte, so Bun cannot close one that sent none.
    const idle =
      runtime.node || process.platform !== "linux"
        ? exchange(ports.live!, "", { ms: 10_000 })
        : undefined;
    const half = exchange(ports.live!, "GET /_health HTTP/1.1\r\n", {
      ms: 10_000,
    });
    await Bun.sleep(100);
    server.child.kill("SIGTERM");
    expect(await code).toBe(1001);
    if (idle) expect((await idle).closed).toBe(true);
    expect((await half).closed).toBe(true);
    expect(await server.child.exited).toBe(0);
  }, 20_000);
});

// Each of these has a process of its own, so they run side by side: several wait for limits of seconds. The bundled
// build is left out, as its server is Bun's.
const processes = [bunRuntime, ...nodeRuntimes];
const each = (
  name: string,
  run: (runtime: Runtime) => Promise<void>,
  on: Runtime[] = processes,
) => {
  if (on.length)
    test.concurrent.each(on)(`conformance: $name: ${name}`, run, 60_000);
};

/** Runs `attack` against a process of `hostile.mjs`, which must live through it. */
const attacked = (
  name: string,
  attack: (port: number, runtime: Runtime) => Promise<void>,
  { mode = "once", on = processes } = {},
) =>
  each(
    name,
    async (runtime) => {
      await using target = start(runtime.command, ["hostile.mjs", mode]);
      const port = Number((await target.line())!.split(" ")[1]);
      await attack(port, runtime);
      await Bun.sleep(100);
      const after = await fetch(`http://localhost:${port}/ok`, {
        signal: AbortSignal.timeout(5000),
      }).catch(async () => {
        target.child.kill("SIGKILL");
        throw new Error(`the server is gone: ${await target.errors}`);
      });
      expect(await after.text()).toBe("ok");
    },
    on,
  );

const statuses = (text: string) =>
  [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((match) => Number(match[1]));
const get = (path: string, headers: Record<string, string | number> = {}) =>
  head(`GET ${path}`, headers);
const upgrade = (path: string, headers: Record<string, string> = {}) =>
  head(`GET ${path}`, { ...upgradeHeaders, ...headers });
const headOf = (text: string) => text.slice(0, text.indexOf("\r\n\r\n"));
const bodyOf = (text: string) => text.slice(text.indexOf("\r\n\r\n") + 4);

/** The answers of a connection, each read by the length or the chunks that its head declares. */
function answersOf(text: string) {
  const all: {
    status: number;
    /** As Node reads it: lower case. */
    head: string;
    body: string;
  }[] = [];
  while (text.includes("\r\n\r\n")) {
    const head = headOf(text).toLowerCase();
    const status = statusOf(text);
    let rest = bodyOf(text);
    let body = "";
    const length = /^content-length: (\d+)$/m.exec(
      head.replaceAll("\r", ""),
    )?.[1];
    if (/transfer-encoding: chunked/.test(head)) {
      expect([head, length]).toEqual([head, undefined]);
      for (;;) {
        const at = rest.indexOf("\r\n");
        const size = Number.parseInt(rest.slice(0, at), 16);
        body += rest.slice(at + 2, at + 2 + size);
        rest = rest.slice(at + 4 + size);
        if (!(size > 0)) break;
      }
    } else {
      // A 304 may tell the length of the body that it does not have.
      body = status === 304 ? "" : rest.slice(0, Number(length ?? 0));
      rest = rest.slice(body.length);
    }
    all.push({ status, head, body });
    text = rest;
  }
  expect(text).toBe("");
  return all;
}

/** A connection that sends `text` and stays as it is, until the test ends it. */
function opened(port: number, text: string, allowHalfOpen = false) {
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen }, () =>
    socket.write(text),
  );
  socket.on("error", () => {});
  return socket;
}

/** Asks `read` until `done` likes what it says, or for `ms`, and gives the last answer. */
async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 5000,
) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}
const count = async (port: number, what: "cancelled" | "live") =>
  Number(await (await fetch(`http://localhost:${port}/${what}`)).text());
const cancelled = (port: number, ms?: number) =>
  until(
    () => count(port, "cancelled"),
    (n) => n > 0,
    ms,
  );

attacked(
  "an upgrade behind a request that waits is answered after it",
  async (port) => {
    for (const [second, expected] of [
      [upgrade("/nope"), 404],
      [upgrade("/api/one/live", { origin: "https://evil.example.com" }), 403],
      [upgrade("/api/one/live"), 101],
    ] as const) {
      const { text } = await exchange(port, get("/slow") + second, {
        ms: 1500,
      });
      expect(statuses(text)).toEqual([200, expected]);
      expect(text.indexOf("slow")).toBeLessThan(
        text.indexOf(`1.1 ${expected}`),
      );
    }
  },
);

attacked("an upgrade request with a body that comes late", async (port) => {
  for (const method of ["POST", "GET"]) {
    const { text } = await exchange(
      port,
      head(`${method} /nope`, { ...upgradeHeaders, "content-length": 7 }),
      { ms: 1500, later: [200, "abcdefg"] },
    );
    expect([method, statuses(text)[0]]).toEqual([method, 404]);
  }
});

attacked(
  "a header that cannot be sent gets 500, also for an upgrade request",
  async (port, runtime) => {
    for (const request of [upgrade("/bad-header"), get("/bad-header")]) {
      const { text } = await exchange(port, request, { ms: 1000 });
      // Bun sends what Node refuses to.
      if (runtime.node) expect(statuses(text)).toEqual([500]);
    }
  },
);

attacked(
  "a stream asked for with upgrade headers is cancelled when the client leaves",
  async (port) => {
    const { text } = await exchange(port, upgrade("/stream"), { ms: 500 });
    expect(text).toContain("tick");
    expect(await cancelled(port)).toBe(1);
  },
);

attacked(
  "nothing stays open when the client of such a request leaves before the answer",
  async (port) => {
    await exchange(port, upgrade("/slow-silent"), { ms: 100 });
    await Bun.sleep(1000);
    expect(await count(port, "live")).toBe(0);
  },
  // Bun drops a body that it gets too late without cancelling it.
  { on: nodeRuntimes },
);

attacked(
  "such a stream is cancelled when the client never reads",
  async (port) => {
    const socket = opened(port, upgrade("/flood"));
    socket.pause();
    // Node sees a write that does not move at the second idle limit.
    expect(await cancelled(port, 40_000)).toBe(1);
    socket.destroy();
  },
);

attacked(
  "an upgrade behind a stream that is not read does not hold the connection",
  async (port) => {
    const socket = opened(port, get("/flood") + upgrade("/nope"));
    socket.pause();
    expect(await cancelled(port, 40_000)).toBe(1);
    socket.destroy();
  },
  { on: nodeRuntimes },
);

attacked(
  "an answer that waits behind another is let go when the client leaves",
  async (port) => {
    // The first never ends: the second is never the connection's.
    for (const second of ["/stream", "/slow-silent"]) {
      await exchange(port, get("/stream") + get(second), { ms: 200 });
      await Bun.sleep(1000);
      expect([second, await count(port, "live")]).toEqual([second, 0]);
    }
  },
  // Bun drops a body that it gets too late without cancelling it.
  { on: nodeRuntimes },
);

attacked(
  "a connection has one request at a time, answered in order, and too many end it",
  async (port, runtime) => {
    const numbered = (n: number, wait: number) =>
      get("/one-by-one", { "x-n": n, "x-wait": wait });
    const few = Array.from({ length: 200 }, (_, n) => n);
    const { text } = await exchange(
      port,
      few.map((n) => numbered(n, (n * 7) % 5)).join(""),
      { until: "<199>" },
    );
    expect(answersOf(text).map(({ body }) => body)).toEqual(
      few.map((n) => `<${n}>`),
    );
    const flood = exchange(port, numbered(0, 9000).repeat(100_000));
    let waits = 0;
    for (let i = 0; i < 20; i++) {
      const began = Date.now();
      await fetch(`http://localhost:${port}/ok`);
      waits = Math.max(waits, Date.now() - began);
      await Bun.sleep(20);
    }
    expect(waits).toBeLessThan(2000);
    if (runtime.node) expect((await flood).closed).toBe(true);
    expect(await (await fetch(`http://localhost:${port}/most`)).text()).toBe(
      "1",
    );
  },
);

attacked(
  "an upgrade never overtakes an answer, also behind one that fails or is large",
  async (port) => {
    // The one that fails has to end the connection, so nothing follows it.
    for (const last of [upgrade("/api/one/live"), get("/ok")]) {
      const { text, closed } = await exchange(
        port,
        get("/slow") + get("/fails") + last,
      );
      expect([statuses(text), closed]).toEqual([[200, 200], true]);
      expect(text).toContain("slow");
    }
    // A write that has to wait for the client goes on behind an upgrade.
    const { text } = await exchange(
      port,
      get("/big") + upgrade("/api/one/live"),
      { until: "HTTP/1.1 101", ms: 5000 },
    );
    expect(statuses(text)).toEqual([200, 101]);
    expect(text.match(/\0/g)?.length).toBe(8 * 1024 * 1024);
  },
);

attacked(
  "whatever head the app gives, the next answer starts where the body ends",
  async (port, runtime) => {
    const abc = { status: 200, body: "abc" };
    for (const [path, expected] of [
      ["/late-length", abc],
      ["/late-gzip", abc],
      ["/late-identity", abc],
      ["/trailer", abc],
      ["/proxied", { status: 200, body: "abc".repeat(1000) }],
      ["/buffers", { status: 200, body: "abcd" }],
      ["/late-buffers", { status: 200, body: "abcd" }],
      ["/one-buffer", { status: 200, body: "abcd" }],
      ["/204", { status: 204, body: "" }],
      ["/205", { status: 205, body: "" }],
      // Bun sends it as it is.
      ["/bad-header-length", runtime.node ? { status: 500, body: "" } : abc],
    ] as const) {
      const { text } = await exchange(
        port,
        get(path) + get("/one-by-one", { "x-n": "next" }),
        { until: "<next>" },
      );
      const [first, second] = answersOf(text);
      expect([path, first?.status, first?.body, second?.body]).toEqual([
        path,
        expected.status,
        expected.body,
        "<next>",
      ]);
      if (path === "/204") expect(first!.head).not.toContain("content-length");
    }
  },
);

attacked(
  "a header with the name of a property of every object",
  async (port) => {
    for (const name of ["__proto__", "constructor", "toString", "valueOf"])
      for (const value of ["a", `a\r\n${name}: b`]) {
        // Written out: in an object `__proto__` is no key.
        const lines = `${name}: ${value}\r\nx-n: odd\r\n\r\n`;
        const plain = head("GET /one-by-one").slice(0, -2) + lines;
        const socket = upgrade("/api/one/live").slice(0, -2) + lines;
        const { text } = await exchange(port, plain + socket, {
          until: "1.1 101",
        });
        expect([name, value, statuses(text)]).toEqual([
          name,
          value,
          [200, 101],
        ]);
        expect(text).toContain("<odd>");
      }
  },
);

attacked(
  "a body that is not read to its end does not hold up the next request",
  async (port) => {
    for (const path of [
      "/unread",
      "/partly",
      "/given-up",
      "/limited",
      "/api/one/post",
      "/nope",
    ])
      for (const size of [10, 5000, 70_000, 150_000, 230_000, 600_000])
        for (const chunked of [false, true]) {
          const body = "x".repeat(size);
          const { text, closed } = await exchange(
            port,
            (chunked
              ? `${head(`POST ${path}`, { "transfer-encoding": "chunked" })}${size.toString(16)}\r\n${body}\r\n0\r\n\r\n`
              : head(`POST ${path}`, { "content-length": size }) + body) +
              get("/one-by-one", { "x-n": "next" }),
            { until: "<next>", ms: 3000 },
          );
          // Node closes the connection when much of the body is left.
          expect([
            path,
            size,
            chunked,
            text.includes("<next>") || (closed && size > 256 * 1024),
          ]).toEqual([path, size, chunked, true]);
        }
  },
);

attacked(
  "what follows an Upgrade that is not taken is no request of its own",
  async (port, runtime) => {
    const evil = get("/one-by-one", { "x-n": "evil" });
    for (const path of ["/ok", "/keeps"]) {
      const { text, closed } = await exchange(
        port,
        get(path, { connection: "Upgrade", upgrade: "h2c" }) +
          head("POST /echo", {
            "content-type": "text/plain",
            "content-length": evil.length,
          }),
        { ms: 1000, later: [200, evil] },
      );
      expect(text).not.toContain("<evil>");
      // Bun goes on with the second request, whose rest Node does not get to see.
      expect([path, statuses(text), closed]).toEqual([
        path,
        runtime.node ? [200] : [200, 200],
        !!runtime.node,
      ]);
    }
  },
);

attacked("more than a thousand headers reach the app", async (port) => {
  const many = Object.fromEntries(
    Array.from({ length: 1200 }, (_, n) => [`x${n}`, 1]),
  );
  const { text } = await exchange(
    port,
    get("/auth", { ...many, authorization: "last" }),
    { until: "\r\n\r\n" },
  );
  // One that refuses so many says so.
  expect(statuses(text)[0] === 431 || text.includes("last")).toBe(true);
  const { text: large } = await exchange(
    port,
    get("/auth", { "x-a": "a".repeat(20_000) }),
    { until: "\r\n\r\n" },
  );
  expect(statuses(large)).toEqual([431]);
});

attacked("a target of another protocol gets 400", async (port) => {
  for (const target of ["foo://x/ok", "*"])
    for (const extra of [{}, upgradeHeaders]) {
      const { text, closed } = await exchange(port, get(target, extra));
      expect([target, statuses(text), closed]).toEqual([target, [400], true]);
    }
});

attacked("a POST with upgrade headers keeps its body", async (port) => {
  const { text } = await exchange(
    port,
    head("POST /echo", {
      ...upgradeHeaders,
      "content-type": "application/json",
      "content-length": 7,
    }) + '{"a":1}',
    { until: '{"body":{"a":1}}' },
  );
  expect(text).toContain('{"body":{"a":1}}');
});

attacked(
  "a Host that would change the path, or two of them, is refused",
  async (port, runtime) => {
    const bad = ["h/api/x", "h\\x", "h?x", "h#x", "u@h", "a b", "h\r\nhost: i"];
    for (const host of bad)
      for (const extra of [
        "",
        "connection: Upgrade\r\nupgrade: websocket\r\n",
      ]) {
        const { text } = await exchange(
          port,
          `GET /ok HTTP/1.1\r\nhost: ${host}\r\n${extra}\r\n`,
          { ms: 1000, until: "\r\n\r\n" },
        );
        // Bun answers some of these; a Node server refuses them all.
        if (runtime.node)
          expect([host, extra, statuses(text)]).toEqual([host, extra, [400]]);
      }
  },
);

attacked("headers that trickle in are cut off", async (port, runtime) => {
  const socket = opened(port, "GET /ok HTTP/1.1\r\n");
  const trickle = setInterval(() => socket.write("x-a: 1\r\n"), 1000);
  const began = Date.now();
  socket.resume();
  await new Promise<void>((resolve) => {
    socket.on("close", () => resolve());
    setTimeout(resolve, 16_000);
  });
  clearInterval(trickle);
  socket.destroy();
  // Bun has no such limit while bytes keep coming.
  if (runtime.node) expect(Date.now() - began).toBeLessThan(14_000);
});

attacked("a second listen in the same tick serves", async () => {}, {
  mode: "twice",
});

attacked(
  "an answer that is there goes out with its length, and a silent stream sends its head",
  async (port) => {
    for (const [path, length, body] of [
      ["/ok", "2", "ok"],
      ["/response", "5", "12345"],
      // Also in place of one that the app declares, as a proxied answer does.
      ["/wrong-length", "5", "12345"],
      ["/empty", "0", ""],
    ] as const) {
      const { text } = await exchange(port, get(path, { connection: "close" }));
      expect([
        path,
        /content-length: (\d+)/i.exec(headOf(text))?.[1],
        /chunked/i.test(headOf(text)),
        bodyOf(text),
      ]).toEqual([path, length, false, body]);
    }
    const silent = await exchange(port, get("/silent"), {
      ms: 4000,
      until: "\r\n\r\n",
    });
    expect(statuses(silent.text)).toEqual([200]);
  },
);

attacked(
  "every value of a header that is sent twice reaches the app",
  async (port) => {
    for (const extra of [{}, upgradeHeaders]) {
      const { text } = await exchange(
        port,
        head("GET /auth", { ...extra, authorization: "a\r\nauthorization: b" }),
        { ms: 2000, until: "a, b" },
      );
      expect(bodyOf(text)).toContain("a, b");
    }
  },
);

// `server.mjs`: what Brick's own app never does, against the Node server alone.
const served = (
  name: string,
  attack: (
    port: number,
    target: ReturnType<typeof start>,
  ) => Promise<void | (() => Promise<unknown>)>,
  { args = [] as string[], mode = "" } = {},
) =>
  each(
    name,
    async (runtime) => {
      const target = start([runtime.node!, ...args], ["server.mjs", mode]);
      let ended: (() => Promise<unknown>) | void;
      try {
        const port = Number((await target.line())!.split(" ")[1]);
        ended = await attack(port, target);
        expect(target.child.exitCode).toBe(null);
        const { text } = await exchange(
          port,
          get("/ok", { connection: "close" }),
          { until: "\r\n\r\n" },
        );
        expect(statuses(text).length).toBe(1);
      } finally {
        target.child.kill();
        await target.child.exited;
      }
      // What it can say only once the process has ended, such as its log.
      await ended?.();
    },
    nodeRuntimes,
  );

interface State {
  live: number;
  closes: [number, string][];
  aborted: string[];
  connections: number;
  /** The most bytes that the server has read of one connection. */
  read: number;
}
const state = async (port: number): Promise<State> =>
  JSON.parse(
    bodyOf((await exchange(port, get("/state", { connection: "close" }))).text),
  );
const settles = (port: number, done: (s: State) => boolean) =>
  until(() => state(port), done);
const ask = (port: number, path: string, headers = {}) =>
  exchange(port, get(path, { connection: "close", ...headers }));
const askUpgrade = (port: number, path: string) =>
  exchange(port, upgrade(path), { ms: 3000 });

served("an app that throws or rejects gets 500", async (port) => {
  for (const path of ["/throw", "/reject"])
    for (const answer of [await ask(port, path), await askUpgrade(port, path)])
      expect([path, statuses(answer.text)]).toEqual([path, [500]]);
});

served("a socket callback that throws is logged", async (port, target) => {
  const socketAt = async (fail = "") => {
    const ws = new WebSocket(`ws://localhost:${port}/ws?fail=${fail}`);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    return ws;
  };
  const echoes = (ws: WebSocket) =>
    new Promise((resolve) => {
      ws.onmessage = ({ data }) => resolve(data);
      ws.send("hi");
    });
  for (const fail of ["open", "close"]) {
    const ws = await socketAt(fail);
    for (const message of ["throw", "reject"]) ws.send(message);
    expect(await echoes(ws)).toBe("hi");
    ws.close();
    await Bun.sleep(100);
  }
  // `open`, two messages on each of the two sockets, and `close`.
  return () =>
    target.errors.then((log) =>
      expect(log.match(/A server callback failed/g)?.length).toBe(6),
    );
});

served("a close reason is cut at a whole character", async (port) => {
  for (const [message, expected] of [
    ["long", [4000, "é".repeat(61)]],
    // A code that no close frame may carry: the client gets none.
    ["code", [1005, ""]],
  ] as const) {
    const ws = new WebSocket(`ws://localhost:${port}/ws`);
    const ended = new Promise<CloseEvent>((resolve) =>
      ws.addEventListener("close", resolve),
    );
    ws.onopen = () => ws.send(message);
    const { code, reason } = await ended;
    expect([code, reason]).toEqual([...expected]);
  }
  const { closes } = await settles(port, (s) => s.closes.length === 2);
  expect(closes[0]).toEqual([4000, "é".repeat(61)]);
});

served(
  "a socket that answers no ping is dropped, one that does stays past every limit",
  async (port) => {
    const alive = new WebSocket(`ws://localhost:${port}/ws`);
    await new Promise((resolve) => (alive.onopen = resolve));
    const silent = opened(port, upgrade("/ws"));
    silent.resume();
    const began = Date.now();
    await new Promise((resolve) => silent.on("close", resolve));
    expect(Date.now() - began).toBeLessThan(2000);
    const { closes } = await state(port);
    expect(closes).toEqual([[1006, ""]]);
    await Bun.sleep(1000);
    const echoed = new Promise((resolve) => (alive.onmessage = resolve));
    alive.send("still");
    expect(((await echoed) as MessageEvent).data).toBe("still");
    alive.close();
  },
);

served(
  "a socket is told the code of a client that closes and ends at once",
  async (port) => {
    const closing = [0x88, 0x82, 0, 0, 0, 0, 4001 >> 8, 4001 & 255];
    for (let i = 0; i < 20; i++) {
      const socket = opened(port, upgrade("/ws"));
      socket.once("data", () => socket.end(Buffer.from(closing)));
      await new Promise((resolve) => socket.on("close", resolve));
    }
    const { closes } = await settles(port, (s) => s.closes.length === 20);
    expect(closes).toEqual(Array.from({ length: 20 }, () => [4001, ""]));
    // And one that only drops: the request of an accepted socket is not aborted.
    const dropped = opened(port, upgrade("/ws"));
    dropped.once("data", () => dropped.destroy());
    await settles(port, (s) => s.closes.length === 21);
    expect((await state(port)).aborted).toEqual([]);
  },
);

served(
  "a client that resets an upgrade while the answer before it is written",
  async (port) => {
    for (let i = 0; i < 5; i++) {
      const socket = opened(port, get("/stream"));
      let got = "";
      socket.on("data", (part) => {
        if (!got) socket.write(upgrade("/ws"));
        got += part;
        if (got.includes("tock")) socket.resetAndDestroy();
      });
      await new Promise((resolve) => socket.on("close", resolve));
      expect(got).toContain("tock");
    }
    expect((await settles(port, (s) => s.live === 0)).live).toBe(0);
  },
  { mode: "writing" },
);

served("a long frame counts as a sign of life", async (port) => {
  // Three times the interval of the pings, which this client never answers.
  const socket = opened(port, upgrade("/ws"));
  let got = "";
  let closed = false;
  socket.on("data", (part) => (got += part));
  socket.on("close", () => (closed = true));
  await until(
    async () => got.includes("1.1 101"),
    (yes) => yes,
  );
  socket.write(Buffer.from([0x81, 0x80 | 126, 0, 200, 0, 0, 0, 0]));
  for (let sent = 0; sent < 200; sent += 10) {
    socket.write("x".repeat(10));
    await Bun.sleep(30);
  }
  await until(
    async () => got.includes("x".repeat(200)),
    (yes) => yes,
  );
  expect([closed, got.includes("x".repeat(200))]).toEqual([false, true]);
  socket.destroy();
});

served(
  "a connection is read no further while much waits, and then goes on",
  async (port) => {
    const large = get("/ok", { "x-a": "a".repeat(15_000) }).repeat(250);
    const waiting = opened(port, get("/stream") + large);
    await until(
      async () => (await state(port)).read,
      (read) => read > 60_000,
    );
    await Bun.sleep(300);
    expect((await state(port)).read).toBeLessThan(256 * 1024);
    waiting.destroy();
    const { text } = await exchange(
      port,
      get("/late") + large + get("/length", { connection: "close" }),
    );
    expect(answersOf(text).map(({ body }) => body)).toEqual([
      "abc",
      ...Array.from({ length: 250 }, () => "ok"),
      "",
    ]);
  },
  { mode: "patient" },
);

served(
  "a connection that counts no bytes is kept while its client answers pings",
  async (port) => {
    // This one answers every ping, and the other none.
    const alive = new WebSocket(`ws://localhost:${port}/ws`);
    let ended = false;
    alive.onclose = () => (ended = true);
    await new Promise((resolve) => (alive.onopen = resolve));
    const silent = opened(port, upgrade("/ws"));
    silent.resume();
    await new Promise((resolve) => silent.on("close", resolve));
    // Several intervals of 200 ms.
    await Bun.sleep(1000);
    expect(ended).toBe(false);
    alive.close();
  },
  { mode: "uncounted" },
);

served("a frame holds what its buffer held when it was sent", async (port) => {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  ws.binaryType = "arraybuffer";
  const got: number[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => ws.send("refill");
    ws.onclose = () => reject(new Error("closed"));
    ws.onmessage = ({ data }) => {
      const bytes = new Uint8Array(data);
      got.push(bytes[0] === bytes.at(-1) ? bytes[0]! : -1);
      if (got.length === 200) resolve();
    };
  });
  expect(got).toEqual(Array.from({ length: 200 }, (_, n) => n));
  ws.onclose = null;
  ws.close();
});

served(
  "an answer that the host gives up before its turn ends the connection",
  async (port) => {
    const began = Date.now();
    const { text, closed } = await exchange(
      port,
      get("/late") + get("/given-up") + get("/ok"),
      { ms: 8000 },
    );
    expect([answersOf(text).map(({ body }) => body), closed]).toEqual([
      ["abc"],
      true,
    ]);
    // Not by the idle limit, which is a minute here.
    expect(Date.now() - began).toBeLessThan(8000);
  },
  { mode: "patient" },
);

served("an idle connection is closed", async (port) => {
  for (const request of [
    // Kept alive after its answer, waiting for an app that never answers, and the same as an upgrade.
    get("/ok"),
    get("/never"),
    upgrade("/never"),
    "GET /ok HTTP/1.1\r\n",
  ]) {
    const { closed } = await exchange(port, request, { ms: 4000 });
    expect([request.split("\r\n")[0], closed]).toEqual([
      request.split("\r\n")[0],
      true,
    ]);
  }
});

served("a request that cannot be made of what came gets 400", async (port) => {
  for (const extra of ["", "connection: Upgrade\r\nupgrade: websocket\r\n"]) {
    const { text } = await exchange(
      port,
      `GET /ok HTTP/1.1\r\nhost: x:99999999\r\nconnection: close\r\n${extra}\r\n`,
    );
    expect(statuses(text)).toEqual([400]);
  }
});

served("a connection that is reset while the app decides", async (port) => {
  for (const request of [upgrade("/slow"), get("/slow")]) {
    const socket = opened(port, request);
    await Bun.sleep(100);
    socket.resetAndDestroy();
  }
  await Bun.sleep(400);
  expect((await settles(port, (s) => s.live === 0)).live).toBe(0);
});

served(
  "a refused upgrade leaves no connection, also when the client keeps its end open",
  async (port) => {
    const socket = opened(port, upgrade("/ok"), true);
    socket.resume();
    await new Promise((resolve) => socket.on("end", resolve));
    expect((await settles(port, (s) => s.connections === 1)).connections).toBe(
      1,
    );
    socket.destroy();
  },
  // The idle limit would close it too.
  { mode: "patient" },
);

served(
  "an answer that comes after the client left is cancelled",
  async (port) => {
    await exchange(port, get("/slow"), { ms: 100 });
    await Bun.sleep(400);
    expect((await state(port)).live).toBe(0);
  },
);

served(
  "a client that left before the server was ready aborts the request",
  async (port) => {
    const { aborted } = await settles(port, (s) => s.aborted.length > 0);
    expect(aborted).toEqual(["/watch"]);
  },
  { mode: "early", args: ["--import", join(here, "slow-platform-node.mjs")] },
);

served(
  "503 when the server cannot be loaded",
  async (port) => {
    for (const request of [get("/ok"), upgrade("/ok")]) {
      const { text } = await exchange(port, request, {
        ms: 3000,
        until: "\r\n\r\n",
      });
      expect(statuses(text)).toEqual([503]);
    }
  },
  { args: ["--import", join(here, "no-platform-node.mjs")] },
);

served(
  "the stream that answers a body past the limit is cancelled",
  async (port) => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    await fetch(`http://localhost:${port}/over`, {
      method: "POST",
      duplex: "half",
      body: new ReadableStream({
        pull: (c) => (sent++ < 130 ? c.enqueue(chunk) : c.close()),
      }),
    } as RequestInit).catch(() => {});
    expect((await settles(port, (s) => s.live === 0)).live).toBe(0);
  },
);

served(
  "bodies that are whole, late, too long, too short or broken",
  async (port) => {
    const length = (text: string) =>
      /content-length: (\w+)/i.exec(headOf(text))?.[1];
    // More chunks than are read at once: it goes on as a stream, with every one.
    const many = await ask(port, "/many");
    expect(length(many.text)).toBeUndefined();
    expect(bodyOf(many.text).match(/x/g)?.length).toBe(40);
    const strings = await ask(port, "/strings");
    expect([length(strings.text), bodyOf(strings.text)]).toEqual(["3", "aé"]);
    for (const path of ["/number", "/fails-first"])
      expect([path, statuses((await ask(port, path)).text)]).toEqual([
        path,
        [500],
      ]);
    // The declared length of a stream is not sent, right or wrong.
    for (const path of ["/late", "/short", "/long", "/not-a-length"]) {
      const { text } = await ask(port, path);
      const [answer] = answersOf(text);
      expect([path, length(text), answer!.body]).toEqual([
        path,
        undefined,
        "abc",
      ]);
    }
    // On HEAD it is, as nothing else tells it.
    for (const [path, declared] of [
      ["/length", "42"],
      ["/short", "10"],
    ] as const) {
      const { text } = await exchange(
        port,
        head(`HEAD ${path}`, { connection: "close" }),
      );
      expect([path, length(text), bodyOf(text)]).toEqual([path, declared, ""]);
    }
    const bad = await exchange(port, head("HEAD /bad-length"), {
      until: "\r\n\r\n",
    });
    expect(statuses(bad.text)).toEqual([500]);
    // A stream that fails after the head ends the connection.
    expect((await exchange(port, get("/fails-later"))).closed).toBe(true);
  },
);

served("a refused upgrade is framed as any other answer", async (port) => {
  for (const [path, first, headers, body] of [
    ["/teapot", "418 Short and stout", ["content-length: 2"], "no"],
    ["/late-gzip", "200 OK", ["transfer-encoding: chunked"], "abc"],
    ["/strings", "200 OK", ["content-length: 3"], "a\u00e9"],
    ["/204", "204 No Content", [], ""],
    ["/205", "205 Reset Content", ["content-length: 0"], ""],
  ] as const) {
    const { text, closed } = await askUpgrade(port, path);
    const [answer] = answersOf(text);
    expect([text.slice(9, text.indexOf("\r\n")), closed]).toEqual([
      first,
      true,
    ]);
    expect([
      path,
      answer!.head
        .split("\r\n")
        .filter((line) => /^(content-length|transfer-encoding)/.test(line)),
      path === "/strings" ? bodyOf(text) : answer!.body,
    ]).toEqual([path, [...headers], body]);
  }
});

served("a large answer to an upgrade arrives whole", async (port) => {
  const { text, closed } = await askUpgrade(port, "/large");
  expect(closed).toBe(true);
  expect(answersOf(text)[0]!.body.length).toBe(128 * 65536);
});

served(
  "a body made of a Node stream that is cancelled ends no process",
  async (port) => {
    for (let i = 0; i < 20; i++)
      for (const answer of [
        await ask(port, "/node-stream"),
        await askUpgrade(port, "/node-stream"),
      ])
        expect(statuses(answer.text)).toEqual([500]);
  },
);

served(
  "a body that breaks is logged once, and not when the client left",
  async (port, target) => {
    for (const path of ["/fails-first", "/fails-later", "/number", "/locked"]) {
      await exchange(port, get(path), { ms: 1000 });
      await askUpgrade(port, path);
    }
    for (const request of [get("/left"), upgrade("/left")])
      await exchange(port, request, { until: "tick" });
    await settles(port, (s) => s.connections === 1);
    await ask(port, "/bad-header");
    await askUpgrade(port, "/bad-header");
    return () =>
      target.errors.then((log) => {
        expect(log.match(/A response could not be sent/g)?.length).toBe(2);
        expect(log.match(/The body of a response failed/g)?.length).toBe(8);
        expect(log).not.toContain("Error: left");
      });
  },
);

served(
  "a stream that cannot be sent, or that is left, is cancelled",
  async (port) => {
    for (const answer of [
      await ask(port, "/bad-header"),
      await askUpgrade(port, "/bad-header"),
    ])
      expect(statuses(answer.text)).toEqual([500]);
    for (const request of [get("/flood"), get("/stream")])
      await exchange(port, request, { ms: 200 });
    expect((await settles(port, (s) => s.live === 0)).live).toBe(0);
  },
);

each("a host with listeners of its own", async (runtime) => {
  await using target = start(runtime.command, ["host.mjs", "listeners"]);
  const port = Number((await target.line())!.split(" ")[1]);
  const plain = async (path: string, headers = {}) =>
    bodyOf((await ask(port, path, headers)).text);
  // Also with a `Host` that Brick refuses.
  for (const host of ["localhost", "a/b"]) {
    const { text } = await exchange(
      port,
      `GET /host HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n\r\n`,
    );
    expect([host, statuses(text), bodyOf(text)]).toEqual([host, [200], "host"]);
  }
  expect(answersOf((await ask(port, "/host-slow")).text)[0]!.body).toBe("host");
  expect(await plain("/api/one/read")).toBe("ok");
  for (const [path, expected] of [
    ["/host-socket", "host hi"],
    ["/api/one/echo", "brick hi"],
  ] as const) {
    const ws = new WebSocket(`ws://localhost:${port}${path}`);
    const got = await new Promise((resolve, reject) => {
      ws.onopen = () => ws.send("hi");
      ws.onmessage = ({ data }) => resolve(data);
      ws.onclose = () => reject(new Error(`${path} closed`));
    });
    expect(got).toBe(expected);
    ws.close();
  }
  expect(await plain("/api/one/read")).toBe("ok");
});

each(
  "the server of an app that has stopped does not listen",
  async (runtime) => {
    await using target = start(runtime.command, ["host.mjs", "failing"]);
    expect([
      await target.line(),
      await target.line(),
      await target.line(),
    ]).toEqual([
      "Brick: the app has stopped, so its server cannot listen.",
      "Brick: the app has stopped, so it cannot listen.",
      "Brick: the app has stopped, so it cannot listen.",
    ]);
    expect(await target.child.exited).toBe(0);
    // Told also when the app stops itself for it.
    expect(await target.errors).toContain("The app failed to start");
  },
);

each(
  "a port that is taken does not matter once another listen has replaced it",
  async (runtime) => {
    await using holder = start(runtime.command, ["listen.mjs", "hold"]);
    const taken = (await holder.line())!.split(" ")[1]!;
    await using target = start(runtime.command, [
      "listen.mjs",
      "replaced",
      taken,
    ]);
    await target.line();
    const port = (await target.line())!.split(" ")[1]!;
    const response = await fetch(`http://localhost:${port}/api/one/read`);
    expect(await response.text()).toBe("ready");
    target.child.kill("SIGTERM");
    expect(await target.child.exited).toBe(0);
    expect(await target.errors).not.toContain("[Brick]");
  },
  // On Bun the first `listen` throws.
  nodeRuntimes,
);

each("stopping right after listen is no failed start", async (runtime) => {
  // On Node also with the app ready long before its server is.
  const slow = ["--import", join(here, "slow-platform-node.mjs")];
  // And with a failure to listen that comes only after the stop.
  const without = ["--import", join(here, "no-platform-node.mjs")];
  for (const args of runtime.node ? [[], slow, without] : [[]]) {
    await using target = start(
      [...runtime.command, ...args],
      ["listen.mjs", "stopped"],
    );
    await target.line();
    expect(await target.child.exited).toBe(0);
    expect(await target.errors).not.toContain("[Brick]");
  }
});

each(
  "an idle request is cut after 10 s, and a streamed body has longer",
  async (runtime) => {
    await using server = await serverOf(runtime);
    const part = (path: string) =>
      exchange(
        server.ports.live!,
        head(`POST ${path}`, { "content-length": 6, connection: "close" }) +
          "abc",
        { ms: 25_000, later: [17_000, "def"] },
      );
    const [buffered, streamed] = await Promise.all([
      part("/echo"),
      part("/upload"),
    ]);
    expect(buffered.text).not.toContain("200");
    expect([
      statusOf(streamed.text),
      streamed.text.includes('{"bytes":6}'),
    ]).toEqual([200, true]);
  },
);
