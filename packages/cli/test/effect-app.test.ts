import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createBrickClient } from "@brickkit/core/client";
import { brick as effectBrick, defineService } from "@brickkit/effect";
import { Effect, Schema } from "effect";
import { Check } from "@sinclair/typebox/value";
import { Kind } from "@sinclair/typebox";
import { isBrickApp, isEffectApp, requireBrickApp } from "../src/app-guard";
import { generateClientContract } from "../src/client-contract";
import { jsonToSocketSchema } from "../src/effect-schema";
import {
  CLI,
  capture,
  freePort,
  runCli,
  tempProject,
  waitFor,
  waitForOutput,
} from "./helpers";

// The CLI's commands against an `@brickkit/effect` app, as against a core one.
const fixture = join(import.meta.dir, "fixtures/effect-app.ts");
const schedulesFixture = join(
  import.meta.dir,
  "fixtures/effect-schedules-app.ts",
);
const token = "0123456789abcdef-secret";
const bearer = { authorization: `Bearer ${token}` };

const roots: string[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited;
  }
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function project(name: string) {
  const root = await tempProject(name);
  roots.push(root);
  return root;
}

function spawn(
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
) {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  return { child, ...capture(child) };
}

const up = async (port: number) => {
  try {
    return (await fetch(`http://localhost:${port}/_health`)).ok;
  } catch {
    return false;
  }
};

describe("loading an Effect app", () => {
  it("is told apart from a core app by what it offers", async () => {
    const app = effectBrick({ services: [], requestLogging: false });
    expect(isEffectApp(app)).toBe(true);
    expect(isBrickApp(app)).toBe(true);
    expect(requireBrickApp(app)).toBe(app);
    expect(isEffectApp({ fetch() {}, listen() {}, definition: {} })).toBe(
      false,
    );
    expect(isBrickApp({})).toBe(false);
    await app.stop();
  });

  it("brick info prints the architecture, sockets included", async () => {
    const { code, stdout, stderr } = await runCli(["info", fixture]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const [hello] = JSON.parse(stdout).services;
    expect(
      hello.actions.map((action: { name: string }) => action.name),
    ).toEqual(["greet"]);
    expect(hello.sockets).toEqual([
      {
        name: "live",
        path: "/api/hello/live",
        description: "Echoes what it hears",
        input: ["say"],
        output: ["said"],
        hasAuthorize: false,
        service: "hello",
      },
    ]);
  });

  it("brick gen openapi writes the document the app serves", async () => {
    const { code, stdout } = await runCli(["gen", "openapi", fixture]);
    expect(code).toBe(0);
    const spec = JSON.parse(stdout);
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/api/hello/greet"].get.description).toBe(
      "Greet someone",
    );
  });

  it("brick lint loads it, and counts a second brick() from @brickkit/effect", async () => {
    const root = await project("effect-lint");
    await Bun.write(
      join(root, "brick.config.ts"),
      `export default { lint: { rules: { "brick/single-app-entry": "error" } } };\n`,
    );
    await Bun.write(
      join(root, "src/app.ts"),
      `import { brick } from "@brickkit/effect";
export default brick({ services: [], requestLogging: false });
`,
    );
    const clean = await runCli(["lint"], { cwd: root });
    expect(clean.stdout).toContain("No lint problems");
    await Bun.write(
      join(root, "src/extra.ts"),
      `import { brick } from "@brickkit/effect";\n\nexport const second = brick({ services: [] });\n`,
    );
    const { code, stdout } = await runCli(["lint"], { cwd: root });
    expect(stdout).toContain("brick/single-app-entry");
    expect(stdout).toContain("src/extra.ts:3:");
    expect(code).toBe(1);
  });
});

describe("the client contract of an Effect app", () => {
  it("brick gen client writes a contract that types and drives the app", async () => {
    const root = await project("effect-client");
    const output = join(root, "contract.ts");
    const generated = await runCli([
      "gen",
      "client",
      fixture,
      "--output",
      output,
    ]);
    expect(generated.code).toBe(0);
    const source = await Bun.file(output).text();
    expect(source).toContain(
      'BrickClientAction<{ "name": string; }, { "message": string; "at": string; }, Record<"RUDE"',
    );
    expect(source).toContain("BrickClientSocket<");

    const { contract } = await import(output);
    expect(contract.hello.greet.config).toEqual({
      path: "/api/hello/greet",
      method: "GET",
    });
    // The server answers what the contract says, through core's client.
    const app = (await import(fixture)).default;
    const server = app.listen(0);
    try {
      const api = createBrickClient({
        baseUrl: `http://localhost:${server.port}`,
        contract,
      });
      expect(await api.hello.greet({ name: "Ada" })).toEqual({
        message: "Hello, Ada",
        at: "1970-01-01T00:00:00.000Z",
      });
      await expect(api.hello.greet({ name: "rude" })).rejects.toMatchObject({
        code: "RUDE",
      });
      const live = api.hello.live.connect();
      const heard = new Promise((resolve) => live.on("said", resolve));
      await live.ready;
      live.send("say", "hi");
      expect(await heard).toEqual({ text: "hi" });
      live.close();
    } finally {
      await app.stop();
    }
  });

  it("writes the same contract twice, and refuses what JSON cannot say about a socket", () => {
    const service = defineService("loop");
    const app = effectBrick({ services: [service], requestLogging: false });
    expect(generateClientContract(app)).toBe(generateClientContract(app));
    // useService(service) on an Effect app is typed from the same contract.
    expect(generateClientContract(app)).toContain(
      'declare module "@brickkit/effect" {\n  interface BrickServices extends AppContract {}',
    );
    const Node: Schema.Codec<any, any> = Schema.Struct({
      next: Schema.optional(Schema.suspend(() => Node)),
    });
    const loop = effectBrick({
      services: [
        (() => {
          const chat = defineService("chat");
          chat.socket({
            name: "live",
            input: { say: Schema.String },
            output: { node: Node },
            handlers: { say: () => Effect.void },
          });
          return chat;
        })(),
      ],
      requestLogging: false,
    });
    expect(() => generateClientContract(loop)).toThrow(/refer to themselves/);
  });
});

describe("socket schemas from JSON Schema", () => {
  /** What the browser does with the contract: give each node its TypeBox kind. */
  const restore = (node: any): any => {
    if (Array.isArray(node)) return node.map(restore);
    if (!node || typeof node !== "object") return node;
    const copy = Object.fromEntries(
      Object.entries(node)
        .filter(([key]) => key !== "__brick_kind")
        .map(([key, value]) => [key, restore(value)]),
    );
    if (node.__brick_kind)
      Object.defineProperty(copy, Kind, { value: node.__brick_kind });
    return copy;
  };
  const checker = (schema: Schema.Top) => {
    const { schema: root, definitions } = Schema.toJsonSchemaDocument(
      schema as never,
    );
    const converted = restore(
      jsonToSocketSchema({ ...root, $defs: definitions }),
    );
    return (value: unknown) => Check(converted, value);
  };

  it("checks what the server sends, as the TypeBox schema of a core socket does", () => {
    const check = checker(
      Schema.Struct({
        id: Schema.Int,
        tags: Schema.Array(Schema.String),
        kind: Schema.Literals(["a", "b"]),
        at: Schema.Date,
        note: Schema.NullOr(Schema.String),
        pair: Schema.Tuple([Schema.String, Schema.Boolean]),
        scores: Schema.Record(Schema.String, Schema.Number),
      }),
    );
    const good = {
      id: 1,
      tags: ["x"],
      kind: "a",
      at: "2026-01-01T00:00:00.000Z",
      note: null,
      pair: ["p", true],
      scores: { a: 1 },
    };
    expect(check(good)).toBe(true);
    for (const bad of [
      { ...good, id: 1.5 },
      { ...good, tags: [1] },
      { ...good, kind: "c" },
      { ...good, note: 3 },
      { ...good, pair: ["p"] },
      { ...good, scores: { a: "1" } },
      { ...good, at: undefined },
    ])
      expect(check(bad)).toBe(false);
  });

  it("writes a definition used twice out in place", () => {
    class Point extends Schema.Class<Point>("Point")({ x: Schema.Number }) {}
    const check = checker(Schema.Struct({ a: Point, b: Point }));
    expect(check({ a: { x: 1 }, b: { x: 2 } })).toBe(true);
    expect(check({ a: { x: 1 }, b: { x: "2" } })).toBe(false);
  });
});

describe("running an Effect app", () => {
  it("brick build bundles it, and the built server serves", async () => {
    const root = await project("effect-build");
    const outdir = join(root, "dist");
    const built = await runCli(["build", fixture, "--outdir", outdir], {
      cwd: root,
    });
    expect(built.stderr).toBe("");
    expect(built.code).toBe(0);
    expect(built.stdout).toContain("Compiled 1 services / 1 routes");
    const ir = await Bun.file(join(outdir, "brick-ir.json")).json();
    expect(ir).toMatchObject({ target: "bun-effect", services: ["hello"] });
    expect(await Bun.file(join(outdir, "routes.js")).exists()).toBe(false);

    const port = freePort();
    const { child, read } = spawn([], { cwd: root });
    child.kill();
    const server = Bun.spawn([process.execPath, join(outdir, "server.js")], {
      cwd: root,
      env: { ...process.env, PORT: String(port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.push(server);
    await waitFor(() => up(port), 15_000, "the built server");
    const response = await fetch(
      `http://localhost:${port}/api/hello/greet?name=Built`,
    );
    expect(await response.json()).toMatchObject({ message: "Hello, Built" });
    void read;
  }, 60_000);

  it("brick start serves it, and its dashboard shows traces, logs, services and the app's tools", async () => {
    const port = freePort();
    const dashboardPort = freePort();
    const { read } = spawn(["start", fixture, "--port", String(port)], {
      env: { EFFECT_DASHBOARD: `${dashboardPort}:${token}` },
    });
    await waitFor(() => up(port), 20_000, "brick start");
    const dashboard = `http://127.0.0.1:${dashboardPort}`;
    const app = `http://localhost:${port}`;
    expect(
      await (await fetch(`${app}/api/hello/greet?name=Zed`)).json(),
    ).toMatchObject({ message: "Hello, Zed" });
    expect((await fetch(`${app}/api/hello/greet?name=rude`)).status).toBe(422);

    const state = async () =>
      (await fetch(`${dashboard}/api/state`, { headers: bearer })).json();
    await waitFor(async () => (await state()).traces.length >= 2);
    const { traces, architecture, failures } = await state();
    const ok = traces.find(
      (trace: any) => trace.status === "ok" && !trace.message,
    );
    expect(ok).toMatchObject({ service: "hello", action: "greet" });
    const line = ok.spans
      .flatMap((span: any) => span.events)
      .find((event: any) => event.name === "log");
    expect(line.attributes["log.message"]).toBe("greeting Zed");
    expect(failures.some((failure: any) => failure.code === "RUDE")).toBe(true);
    const [hello] = architecture.schema.services;
    expect(hello.name).toBe("hello");
    expect(hello.sockets.map((socket: any) => socket.name)).toEqual(["live"]);
    // Logs are the dashboard's, not the console's.
    expect(read()).not.toContain("greeting Zed");

    const mcp = (method: string, params?: object) =>
      fetch(`${dashboard}/mcp`, {
        method: "POST",
        headers: {
          ...bearer,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }).then((response) => response.json());
    const tools = (await mcp("tools/list")).result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(tools).toContain("count_greetings");
    expect(
      (await mcp("tools/call", { name: "count_greetings", arguments: {} }))
        .result.structuredContent,
    ).toEqual({ result: 7 });
  }, 60_000);

  it("brick dev serves it with the dev dashboard, and restarts on a change", async () => {
    const root = await project("effect-dev");
    const entry = join(root, "app.ts");
    const source = (
      greeting: string,
    ) => `import { Effect, Schema } from "effect";
import { brick, defineService } from "@brickkit/effect";
const hello = defineService("hello");
hello.action({
  name: "greet",
  method: "GET",
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.String,
  execute: ({ input, ctx }) =>
    Effect.sync(() => {
      ctx.logger.warn("saw " + input.name);
      return ${JSON.stringify(greeting)} + input.name;
    }),
});
export default brick({ services: [hello], requestLogging: false, telemetry: true });
`;
    await Bun.write(entry, source("hi "));
    const port = freePort();
    const dashboardPort = freePort();
    spawn(
      [
        "dev",
        entry,
        "--port",
        String(port),
        "--dashboard-port",
        String(dashboardPort),
      ],
      { cwd: root },
    );
    await waitFor(() => up(port), 20_000, "brick dev");
    const call = async (name: string) =>
      (
        await fetch(`http://localhost:${port}/api/hello/greet?name=${name}`)
      ).text();
    expect(await call("a")).toBe("hi a");

    const dashboard = `http://127.0.0.1:${dashboardPort}`;
    const state = async () => (await fetch(`${dashboard}/api/state`)).json();
    await waitFor(async () => (await state()).traces.length === 1);
    const { traces, architecture } = await state();
    expect(traces[0]).toMatchObject({ service: "hello", action: "greet" });
    const logged = traces[0].spans
      .flatMap((span: any) => span.events)
      .find((event: any) => event.name === "log");
    expect(logged.attributes).toMatchObject({
      "log.level": "warn",
      "log.message": "saw a",
    });
    expect(architecture.schema.services[0].actions[0].path).toBe(
      "/api/hello/greet",
    );

    await Bun.write(entry, source("hello "));
    await waitFor(async () => {
      try {
        return (await call("b")) === "hello b";
      } catch {
        return false;
      }
    }, 20_000);
    expect((await state()).architecture.generation).toBeGreaterThan(
      architecture.generation,
    );
  }, 60_000);
});

describe("schedules of an Effect app", () => {
  it("brick schedules lists them and makes one due, and brick worker runs them", async () => {
    const root = await project("effect-schedules");
    const env = { EFFECT_SCHEDULES_DB: join(root, "schedules.db") };
    const listing = await runCli(["schedules", schedulesFixture], { env });
    expect(listing.code).toBe(0);
    expect(listing.stdout).toMatch(/^NAME\s+WHEN\s+NEXT RUN\s+LAST RUN/);
    expect(listing.stdout).toMatch(/report\s+.*disabled\s+never/);

    const due = await runCli(
      ["schedules", schedulesFixture, "--run", "report"],
      { env },
    );
    expect(due.stdout).toContain("'report' is due now");

    const { read } = spawn(["worker", schedulesFixture], { env });
    await waitForOutput(read, "Running 2 schedules: warm-cache, report");
    await waitFor(async () => {
      const after = await runCli(["schedules", schedulesFixture], { env });
      return (
        /warm-cache\s+every 6h\s+\S+\s+succeeded/.test(after.stdout) &&
        /report\s+.*disabled\s+succeeded/.test(after.stdout)
      );
    }, 20_000);
  }, 60_000);

  it("shows them in the dev dashboard's Schedules view, and runs one", async () => {
    const root = await project("effect-schedules-dev");
    const env = { EFFECT_SCHEDULES_DB: join(root, "schedules.db") };
    const port = freePort();
    const dashboardPort = freePort();
    spawn(
      [
        "dev",
        schedulesFixture,
        "--port",
        String(port),
        "--dashboard-port",
        String(dashboardPort),
      ],
      { env },
    );
    await waitFor(() => up(port), 20_000, "brick dev");
    const dashboard = `http://127.0.0.1:${dashboardPort}`;
    const list = async (): Promise<any[]> =>
      (await fetch(`${dashboard}/api/schedules`)).json();
    await waitFor(async () => (await list()).length === 2);
    const started = await fetch(`${dashboard}/api/schedules/report`, {
      method: "POST",
      headers: { "x-brick-dashboard": "1" },
    });
    expect(await started.json()).toEqual({ started: true });
    await waitFor(async () => {
      const report = (await list()).find((item) => item.name === "report");
      return report?.runs[0]?.trigger === "manual";
    });
  }, 60_000);
});

describe("databases of an Effect app", () => {
  it("brick db generate writes the migration, and migrate and push say they cannot yet", async () => {
    // The tables are drizzle 1.0's, which only @brickkit/effect's folder holds.
    const parent = resolve(import.meta.dir, "../../effect/.brick");
    await mkdir(parent, { recursive: true });
    const root = join(parent, `cli-db-${crypto.randomUUID().slice(0, 8)}`);
    await mkdir(root);
    roots.push(root);
    const entry = join(root, "app.ts");
    await Bun.write(
      entry,
      `import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { brick, defineDatabase, defineService } from "@brickkit/effect";
const notes = sqliteTable("notes", { id: text("id").primaryKey(), body: text("body").notNull() });
const database = defineDatabase({ tables: { notes }, sqlite: ":memory:" });
export default brick({ services: [defineService("notes", { database })], requestLogging: false });
`,
    );
    const out = join(root, "drizzle");
    const generated = await runCli(["db", "generate", entry, "--out", out], {
      cwd: root,
    });
    expect(generated.stderr).toBe("");
    expect(generated.stdout).toContain("notes (sqlite): wrote");
    const sql = await Bun.file(join(out, "notes", "0000_migration.sql")).text();
    expect(sql).toContain("CREATE TABLE `notes`");
    for (const command of ["migrate", "push"]) {
      const refused = await runCli(["db", command, entry], { cwd: root });
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("cannot reach an Effect app's database");
    }
  }, 60_000);
});
