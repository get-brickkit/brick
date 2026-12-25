import { describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import * as Brick from "@brickkit/core";
import {
  createBrickClient,
  type BrickClientSocket,
} from "@brickkit/core/client";
import { Context, Effect } from "effect";
import { createServer, isRunnableDevEnvironment, build } from "vite";
import { brickClient } from "../src/vite";
import { tempProject, waitFor } from "./helpers";

it("loads any default-exported app and reloads edits to its action dependencies", async () => {
  const root = await tempProject("vite-test");
  const actions = (value: string) => `import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
const service = Brick.Service("reload");
service.action({ name: "value", output: Schema.String, input: Schema.Struct({ id: Schema.String${value == "after" ? ", locale: Schema.String" : ""} }), execute: () => Effect.succeed(${JSON.stringify(value)}) });
export default service;
`;
  await Bun.write(join(root, "actions.ts"), actions("before"));
  await Bun.write(
    join(root, "any-name.ts"),
    `import * as Brick from "@brickkit/core";
import service from "./actions";
export default Brick.App({ services: [service], requestLogging: false });
`,
  );
  const server = await createServer({
    configFile: false,
    root,
    logLevel: "silent",
    plugins: [brickClient({ entry: "./any-name.ts" })],
    server: { middlewareMode: true },
  });
  try {
    const environment = server.environments.ssr!;
    expect(isRunnableDevEnvironment(environment)).toBe(true);
    if (!isRunnableDevEnvironment(environment))
      throw new Error("Missing runnable SSR environment");
    const contractFile = join(root, "_brick/contract.ts");
    const initialContract = await Bun.file(contractFile).text();
    expect(initialContract).toContain('"id": string');
    expect(initialContract).not.toContain('"locale": string');
    const app = (await environment.runner.import("virtual:brick-app")).default;
    // Input is strict: only the edited action takes a locale.
    const request = (body: object) =>
      new Request("http://localhost/api/reload/value", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(await (await app.fetch(request({ id: "1" }))).text()).toBe("before");
    await Bun.write(join(root, "actions.ts"), actions("after"));
    await waitFor(async () => {
      const updated = (await environment.runner.import("virtual:brick-app"))
        .default;
      return (
        (await (
          await updated.fetch(request({ id: "1", locale: "en" }))
        ).text()) === "after" &&
        (await Bun.file(contractFile).text()).includes('"locale": string')
      );
    }, 5000);
    expect(await Bun.file(contractFile).text()).toContain('"locale": string');
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

describe("beside a server environment that pre-bundles its dependencies, as Cloudflare's does", () => {
  /** A Vite project in `web`, with its app in `api` beside it. */
  const project = async (name: string) => {
    const folder = await tempProject(name);
    const root = join(folder, "web");
    await Bun.write(join(root, "package.json"), "{}");
    await Bun.write(
      join(folder, "api/app.ts"),
      `import * as Brick from "@brickkit/core";
import service from "./actions";
export default Brick.App({ services: [service], requestLogging: false });
`,
    );
    const edit = (field: string) =>
      Bun.write(
        join(folder, "api/actions.ts"),
        `import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
const service = Brick.Service("prebundled");
service.action({ name: "value", input: Schema.Struct({ ${field}: Schema.String }), execute: () => Effect.succeed("ok") });
export default service;
`,
      );
    await edit("before");
    const start = () =>
      createServer({
        configFile: false,
        root,
        logLevel: "silent",
        environments: {
          ssr: {
            optimizeDeps: { noDiscovery: false },
            resolve: { noExternal: true },
          },
        },
        plugins: [brickClient({ entry: "../api/app.ts", dashboard: false })],
        server: { middlewareMode: true },
      });
    return { folder, root, edit, start };
  };

  it("loads the app, and again after an edit outside the Vite root", async () => {
    const { folder, root, edit, start } = await project("vite-prebundled");
    const server = await start();
    try {
      expect(server.environments.ssr!.depsOptimizer).toBeDefined();
      const contract = () => Bun.file(join(root, "_brick/contract.ts")).text();
      expect(await contract()).toContain('"before": string');
      await edit("after");
      await waitFor(
        async () => (await contract()).includes('"after": string'),
        5000,
      );
      expect(await contract()).not.toContain('"before": string');
    } finally {
      await server.close();
      await rm(folder, { recursive: true, force: true });
    }
  }, 15000);

  it("keeps what an earlier start pre-bundled", async () => {
    const { folder, root, start } = await project("vite-prebundled-cache");
    const cache = join(root, "node_modules/.vite/deps_ssr");
    try {
      const first = await start();
      await waitFor(() => Bun.file(join(cache, "_metadata.json")).exists());
      await first.close();
      await Bun.write(join(cache, "kept"), "");
      await (await start()).close();
      expect(await Bun.file(join(cache, "kept")).exists()).toBe(true);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 15000);
});

it("loads an @brickkit/core app, writes its contract, and serves it through the virtual module", async () => {
  const root = await tempProject("vite-effect");
  await Bun.write(
    join(root, "app.ts"),
    `import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
const service = Brick.Service("pages");
service.action({
  name: "title",
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.String,
  execute: ({ input }) => Effect.succeed("page " + input.id),
});
export const app = Brick.App({ services: [service], requestLogging: false });
`,
  );
  const server = await createServer({
    configFile: false,
    root,
    logLevel: "silent",
    plugins: [brickClient({ entry: "./app.ts", dashboard: false })],
    server: { middlewareMode: true },
  });
  try {
    const environment = server.environments.ssr!;
    if (!isRunnableDevEnvironment(environment))
      throw new Error("Missing runnable SSR environment");
    expect(await Bun.file(join(root, "_brick/contract.ts")).text()).toContain(
      'BrickClientAction<{ "id": string; }, string, {}>',
    );
    const app = (await environment.runner.import("virtual:brick-app")).default;
    const response = await app.fetch(
      new Request("http://localhost/api/pages/title", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "7" }),
      }),
    );
    expect(await response.text()).toBe("page 7");
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

it("rejects a default export that is no app and prevents browser imports of the backend", async () => {
  const root = await tempProject("vite-test");
  await Bun.write(join(root, "bad.ts"), "export default {};\n");
  await Bun.write(
    join(root, "client.ts"),
    'import app from "virtual:brick-app"; console.log(app);\n',
  );
  try {
    await expect(
      createServer({
        configFile: false,
        root,
        logLevel: "silent",
        plugins: [brickClient({ entry: "bad.ts" })],
        server: { middlewareMode: true },
      }),
    ).rejects.toThrow("export an app made with Brick.App()");
    await Bun.write(
      join(root, "good.ts"),
      `import * as Brick from "@brickkit/core";
export default Brick.App({ services: [], requestLogging: false });`,
    );
    await expect(
      build({
        configFile: false,
        root,
        logLevel: "silent",
        plugins: [brickClient({ entry: "good.ts" })],
        build: {
          write: false,
          rolldownOptions: { input: join(root, "client.ts") },
        },
      }),
    ).rejects.toThrow("server-only");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("generates the contract before a cold production build without bundling the backend", async () => {
  const root = await tempProject("vite-test");
  const entry = resolve(import.meta.dir, "fixtures/client-app.ts");
  await Bun.write(
    join(root, "client.ts"),
    `import { createBrickQueryClient } from "@brickkit/core/tanstack-query";
import { contract } from "./_brick/contract";
export const api = createBrickQueryClient({ baseUrl: "http://localhost", contract });
export const options = api.records.search.queryOptions({ input: { term: "typed" } });
`,
  );
  try {
    expect(await Bun.file(join(root, "_brick/contract.ts")).exists()).toBe(
      false,
    );
    const result = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [brickClient({ entry })],
      build: {
        write: false,
        rolldownOptions: { input: join(root, "client.ts") },
      },
    });
    expect(await Bun.file(join(root, "_brick/contract.ts")).exists()).toBe(
      true,
    );
    const outputs = Array.isArray(result) ? result : [result];
    const source = outputs
      .flatMap((output) => ("output" in output ? output.output : []))
      .filter((output) => output.type === "chunk")
      .map((output) => output.code)
      .join("\n");
    expect(source).toContain("/v2/records/:doctype/value");
    expect(source).not.toContain("__backend_only__");
    expect(source).not.toContain("__unselected__");
    expect(source).not.toContain("Brick.Service");
    expect(source).not.toContain("bun:sqlite");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("preserves unchanged contracts and recovers from invalid edits with updated schemas and routes", async () => {
  const { stat } = await import("node:fs/promises");
  const root = await tempProject("vite-test");
  const file = join(root, "actions.ts");
  const output = join(root, "_brick/contract.ts");
  const source = (
    implementation: string,
    method = "POST",
    path = "/before",
    extra = "",
  ) => `
import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
const service = Brick.Service("watched");
service.action({ name: "value", input: Schema.Struct({ id: Schema.String }), output: Schema.String, method: ${JSON.stringify(method)}, path: ${JSON.stringify(path)}, execute: () => Effect.succeed(${JSON.stringify(implementation)}) });
${extra}
export default service;
`;
  await Bun.write(file, source("before"));
  await Bun.write(
    join(root, "app.ts"),
    `import * as Brick from "@brickkit/core"; import service from "./actions"; export default Brick.App({ services: [service] });`,
  );
  let hotUpdates = 0;
  const errors: unknown[] = [];
  const server = await createServer({
    configFile: false,
    root,
    logLevel: "silent",
    plugins: [
      brickClient({ entry: "app.ts" }),
      {
        name: "observe-updates",
        hotUpdate() {
          if (this.environment.name === "ssr") hotUpdates++;
        },
      },
    ],
    server: { middlewareMode: true, watch: null },
  });
  // Drive Vite's change handler directly: Chokidar throttles rapid fixture writes.
  // The other HMR tests cover delivery through the real filesystem watcher.
  async function update(source: string) {
    await Bun.write(file, source);
    server.watcher.emit("change", file);
  }
  // The real Vite error channel drives its browser overlay.
  const hot = server.environments.ssr!.hot;
  const send = hot.send.bind(hot);
  hot.send = ((...args: Parameters<typeof send>) => {
    errors.push(args[0]);
    return send(...args);
  }) as typeof hot.send;
  try {
    const initial = await Bun.file(output).text();
    const timestamp = (await stat(output)).mtimeMs;
    await update(source("implementation only"));
    await waitFor(async () => hotUpdates > 0);
    expect(await Bun.file(output).text()).toBe(initial);
    expect((await stat(output)).mtimeMs).toBe(timestamp);
    await update("export default { syntax error");
    await waitFor(async () =>
      errors.some(
        (value) =>
          !!value &&
          typeof value === "object" &&
          "type" in value &&
          value.type === "error",
      ),
    );
    expect(await Bun.file(output).text()).toBe(initial);
    await update(
      source(
        "fixed",
        "PATCH",
        "/after/:id",
        'service.action({ name: "added", output: Schema.Number, execute: () => Effect.succeed(1) });',
      ),
    );
    await waitFor(async () =>
      (await Bun.file(output).text()).includes('"added"'),
    );
    expect(await Bun.file(output).text()).toContain("PATCH");
    expect(await Bun.file(output).text()).toContain("/after/:id");
    await update(source("removed", "GET", "/final"));
    await waitFor(
      async () => !(await Bun.file(output).text()).includes('"added"'),
    );
    expect(await Bun.file(output).text()).toContain("GET");
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

it("removes actions registered on an imported service singleton after edits", async () => {
  const root = await tempProject("vite-test");
  const registration = join(root, "actions.ts");
  const contractFile = join(root, "_brick/contract.ts");
  await Bun.write(
    join(root, "service.ts"),
    'import * as Brick from "@brickkit/core"; export const service = Brick.Service("singleton");',
  );
  const source = (name: string) =>
    `import { Effect } from "effect"; import { service } from "./service"; service.action({ name: ${JSON.stringify(name)}, execute: () => Effect.succeed("ok") });`;
  await Bun.write(registration, source("removed"));
  await Bun.write(
    join(root, "app.ts"),
    'import * as Brick from "@brickkit/core"; import { service } from "./service"; import "./actions"; export default Brick.App({ services: [service] });',
  );
  const server = await createServer({
    configFile: false,
    root,
    logLevel: "silent",
    plugins: [brickClient({ entry: "app.ts" })],
    server: { middlewareMode: true },
  });
  try {
    expect(await Bun.file(contractFile).text()).toContain('"removed"');
    await Bun.write(registration, source("added"));
    await waitFor(
      async () => (await Bun.file(contractFile).text()).includes('"added"'),
      5000,
    ).catch(() => {});
    const updatedSource = await Bun.file(contractFile).text();
    expect(updatedSource).toContain('"added"');
    expect(updatedSource).not.toContain('"removed"');
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

it("passes a refused socket on through the dev proxy, so the client stops", async () => {
  const Never = Brick.Middleware({
    provides: Context.Service<{ id: string }>("test/proxy/Actor"),
    resolve: () => Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
  });
  const service = Brick.Service("chat", { middleware: [Never] });
  service.socket({ name: "live", input: {}, output: {}, handlers: {} });
  const app = Brick.App({ services: [service], requestLogging: false });
  const server = await createServer({
    configFile: false,
    root: await tempProject("vite-proxy"),
    logLevel: "silent",
    server: {
      port: 0,
      proxy: {
        "/api": { target: `http://localhost:${app.listen(0).port}`, ws: true },
      },
    },
  });
  try {
    await server.listen();
    const { port } = server.httpServer!.address() as { port: number };
    const live = createBrickClient({
      baseUrl: `http://localhost:${port}`,
      contract: {
        chat: {
          live: {
            kind: "socket",
            name: "live",
            serviceName: "chat",
            config: { path: "/api/chat/live" },
            output: {},
          } satisfies BrickClientSocket,
        },
      },
    }).chat.live.connect();
    try {
      await expect(live.ready).rejects.toMatchObject({
        kind: "refused",
        code: "UNAUTHORIZED",
      });
    } finally {
      live.close();
    }
  } finally {
    await server.close();
    await app.stop(true);
  }
});
