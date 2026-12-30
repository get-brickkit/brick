import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import {
  createRequestClient,
  type BrickClientAction,
  type RequestClientOptions,
} from "../src/client";
import {
  contract,
  cookiesOf,
  gate,
  hung,
  pageOf,
  services,
} from "./fixtures/request-client-app";
import { track } from "./helpers";

const app = Brick.App({ services, requestLogging: false });
const clientFor = (
  request: Request,
  options: Partial<RequestClientOptions<typeof contract>> = {},
) => createRequestClient({ app, request, contract, ...options });

beforeEach(() => {
  gate.size = 1;
  hung.started = Promise.withResolvers();
});

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

describe("the user of a call", () => {
  it("is the one of the page's cookie, and nobody without it", async () => {
    expect(await clientFor(pageOf("ada")).users.me({ n: 1 })).toEqual({
      id: "ada",
      n: 1,
    });
    await expect(clientFor(pageOf()).users.me({ n: 1 })).rejects.toMatchObject({
      name: "ActionExecutionError",
      code: "UNAUTHORIZED",
      status: 401,
    });
  });

  it("stays its own while the calls of 200 pages run at once", async () => {
    const pages = Array.from({ length: 200 }, (_, n) => n);
    // No call is answered before all of them wait in their handlers.
    gate.size = pages.length * 3;
    const answers = await Promise.all(
      pages.map(async (n) => {
        const cookies: string[] = [];
        const api = clientFor(pageOf(`user${n}`), {
          onSetCookie: (value) => cookies.push(value),
        });
        const calls = await Promise.all([
          // The same call twice: neither is shared with another page.
          api.users.me({ n: 7 }),
          api.users.me({ n: 7 }),
          api.users.save({ n }),
          api.open.cookies({ status: 200, tag: `user${n}-` }),
        ]);
        return { calls: calls.slice(0, 3), cookies };
      }),
    );
    expect(answers).toEqual(
      pages.map((n) => ({
        calls: [
          { id: `user${n}`, n: 7 },
          { id: `user${n}`, n: 7 },
          { id: `user${n}`, n },
        ],
        cookies: cookiesOf(`user${n}-`),
      })),
    );
  });
});

describe("the headers of a call", () => {
  const sent = {
    cookie: "user=ada",
    authorization: "Bearer page",
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    host: "evil.test",
    origin: "https://evil.test",
    "content-length": "5",
    "content-type": "text/html",
    "x-forwarded-for": "10.0.0.1",
    "x-forwarded-host": "evil.test",
    "x-request-id": "req_page",
    "x-trace-id": "tr_page",
    "x-brick-dashboard": "signed",
  };
  const page = () => new Request("http://app.test/page", { headers: sent });

  it("are the cookie, the authorization and the trace of the page, and no other", async () => {
    const got = await clientFor(page()).open.headers({ text: "a longer body" });
    expect(got).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      cookie: sent.cookie,
      authorization: sent.authorization,
      traceparent: sent.traceparent,
    });
  });

  it("are those of `forward` instead, when it is set", async () => {
    const got = await clientFor(page(), {
      forward: ["Cookie", "x-request-id", "x-missing"],
    }).open.headers({});
    expect(got).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      cookie: sent.cookie,
      "x-request-id": "req_page",
    });
  });

  it("give way to a header that the call sets, in any case", async () => {
    const api = clientFor(page());
    const got = await api.open.headers(
      {},
      { headers: { Authorization: "Bearer mine", COOKIE: "" } },
    );
    expect(got.authorization).toBe("Bearer mine");
    expect(got.cookie ?? "").toBe("");
    // Only for that call.
    expect((await api.open.headers({})).cookie).toBe(sent.cookie);
  });
});

describe("the cookies of an answer", () => {
  for (const status of [200, 401])
    it(`reach onSetCookie one by one, from a ${status}`, async () => {
      const response = new Headers();
      await clientFor(pageOf(), {
        onSetCookie: (value) => response.append("set-cookie", value),
      })
        .open.cookies({ status, tag: "" })
        .catch(() => {});
      expect(response.getSetCookie()).toEqual(cookiesOf(""));
    });
});

it("passes on what onSetCookie throws", async () => {
  const mine = new Error("headers are sent");
  const failed = clientFor(pageOf(), {
    onSetCookie: () => {
      throw mine;
    },
  }).open.cookies({ status: 200, tag: "" });
  expect(await failed.catch((error) => error)).toBe(mine);
});

it("keeps the app's own words out of the message when a body breaks off", async () => {
  const error = await clientFor(pageOf(), {
    app: {
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull: (controller) => controller.error(new Error("db password")),
          }),
        ),
    },
  })
    .open.headers({})
    .catch((error) => error);
  expect(error.name).toBe("BrickTransportError");
  expect(error.message).toContain("broke off");
  expect(error.message).not.toContain("password");
});

it("reads a body of strings, as Bun sends one", async () => {
  const answer = await clientFor(pageOf(), {
    app: {
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const part of ['{"name":', '"\u20ac"}'])
                controller.enqueue(part);
              controller.close();
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    },
  }).open.headers({});
  expect(answer).toEqual({ name: "\u20ac" } as never);
});

describe("the end of the page", () => {
  for (const name of ["hang", "endless"] as const) {
    it(`ends a call that does not end itself (${name})`, async () => {
      const left = new AbortController();
      const call = clientFor(pageOf("ada", { signal: left.signal })).open[name](
        undefined,
        { signal: new AbortController().signal },
      );
      await hung.started.promise;
      left.abort();
      expect(await call.catch((error) => error.name)).toBe("AbortError");
    });

    it(`is not needed when the call has a time limit or a signal of its own (${name})`, async () => {
      const api = clientFor(pageOf("ada"));
      const own = new AbortController();
      const call = api.open[name](undefined, { signal: own.signal });
      await hung.started.promise;
      own.abort();
      expect(await call.catch((error) => error.name)).toBe("AbortError");
      const late = api.open[name](undefined, { timeoutMs: 5 });
      expect(await late.catch((error) => error.cause.name)).toBe(
        "TimeoutError",
      );
    });
  }

  // Some servers abort with the error of the socket.
  for (const when of ["during", "before"])
    it(`is an AbortError whatever the reason of the server is (${when} the call)`, async () => {
      const left = new AbortController();
      const api = clientFor(pageOf("ada", { signal: left.signal }));
      if (when === "before") left.abort(new Error("closed"));
      const call = api.open.hang(undefined, { timeoutMs: 60_000 });
      const failed = call.catch((error) => error.name);
      if (when === "during") {
        await hung.started.promise;
        left.abort(new Error("closed"));
      }
      expect(await failed).toBe("AbortError");
    });

  for (const when of ["while it is read", "before it is there"])
    it(`cancels the body of an app that ignores the abort, ${when}`, async () => {
      const left = new AbortController();
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const cancelled = Promise.withResolvers<void>();
      let pulls = 0;
      const body = new ReadableStream({
        async pull(controller) {
          // Lets timers run between the chunks.
          await new Promise((resolve) => setTimeout(resolve));
          controller.enqueue(new Uint8Array(1));
          if (++pulls === 3) asked.resolve();
        },
        cancel: () => cancelled.resolve(),
      });
      const early = when === "before it is there";
      const failed = clientFor(pageOf("ada", { signal: left.signal }), {
        app: {
          fetch: async () => {
            if (early) {
              asked.resolve();
              await answer.promise;
            }
            return new Response(body);
          },
        },
      })
        .open.headers({})
        .catch((error) => error.name);
      await asked.promise;
      left.abort();
      answer.resolve();
      expect(await failed).toBe("AbortError");
      await cancelled.promise;
    });

  it("interrupts the action that a call was waiting for", async () => {
    const started = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();
    const service = Brick.Service("waits");
    service.action({
      name: "forever",
      public: true,
      execute: () =>
        Effect.sync(() => started.resolve()).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())),
        ),
    });
    const forever: BrickClientAction<undefined, unknown> = {
      kind: "action",
      name: "forever",
      serviceName: "waits",
      config: { method: "POST", path: "/api/waits/forever" },
    };
    const left = new AbortController();
    const api = createRequestClient({
      app: Brick.App({ services: [service], requestLogging: false }),
      contract: { waits: { forever } },
      request: pageOf("ada", { signal: left.signal }),
    });
    const call = api.waits.forever().catch((error) => error.name);
    await started.promise;
    left.abort();
    expect(await call).toBe("AbortError");
    await interrupted.promise;
  });

  it("starts no call once the client has left", async () => {
    let calls = 0;
    const api = clientFor(pageOf("ada", { signal: AbortSignal.abort() }), {
      app: {
        fetch: async () => {
          calls++;
          return new Response();
        },
      },
    });
    expect(await api.open.headers({}).catch((error) => error.name)).toBe(
      "AbortError",
    );
    expect(calls).toBe(0);
  });

  it("leaves a later call its user, after the answer was sent", async () => {
    const later = Promise.withResolvers<unknown>();
    const answered = Promise.withResolvers<void>();
    server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const api = clientFor(request);
        later.resolve(answered.promise.then(() => api.users.me({ n: 2 })));
        return new Response("page");
      },
    });
    const page = await fetch(server.url, { headers: { cookie: "user=ada" } });
    expect(await page.text()).toBe("page");
    answered.resolve();
    expect(await later.promise).toEqual({ id: "ada", n: 2 });
  });

  it("is seen when the browser of a served page goes away", async () => {
    const ended = Promise.withResolvers<string>();
    server = Bun.serve({
      port: 0,
      fetch: (request) =>
        clientFor(request)
          .open.hang()
          .then(
            () => new Response(),
            (error) => {
              ended.resolve(error.name);
              return new Response();
            },
          ),
    });
    const left = new AbortController();
    const page = fetch(server.url, { signal: left.signal }).catch(() => {});
    await hung.started.promise;
    left.abort();
    await page;
    expect(await ended.promise).toBe("AbortError");
  });
});

it("says that a socket belongs in the browser", () => {
  expect(() => clientFor(pageOf("ada")).open.live.connect()).toThrow(
    "opens no sockets",
  );
});

describe("a limit per address", () => {
  const limited = (clientIp?: Brick.ClientIp) => {
    const service = Brick.Service("limited", {
      storage: Brick.Storage({ driver: Brick.memory() }),
    });
    service.action({
      name: "once",
      public: true,
      output: Schema.String,
      rateLimit: { per: "ip", max: 1, windowMs: 60_000 },
      execute: () => Effect.succeed("ok"),
    });
    const once: BrickClientAction<undefined, string> = {
      kind: "action",
      name: "once",
      serviceName: "limited",
      config: { method: "POST", path: "/api/limited/once" },
    };
    const app = track(
      Brick.App({ services: [service], requestLogging: false, clientIp }),
    );
    app.listen(0);
    return async (forward?: string[]) => {
      const { limited } = createRequestClient({
        app,
        contract: { limited: { once } },
        request: pageOf("ada", { headers: { "x-real-ip": "10.0.0.1" } }),
        forward,
      });
      const answers = [];
      for (let n = 0; n < 2; n++)
        answers.push(await limited.once().catch((error) => error.code));
      return answers;
    };
  };
  const byHeader: Brick.ClientIp = ({ request, peer }) =>
    request.headers.get("x-real-ip") ?? peer;

  it("does not count a call, which has none, and says so", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await limited()()).toEqual(["ok", "ok"]);
      expect(await limited(byHeader)()).toEqual(["ok", "ok"]);
      expect(warn.mock.calls.flat().join()).toContain("no client address");
    } finally {
      warn.mockRestore();
    }
  });

  it("counts it when `forward` names the header that `clientIp` reads", async () => {
    expect(await limited(byHeader)(["x-real-ip"])).toEqual([
      "ok",
      "RATE_LIMITED",
    ]);
  });
});

describe("where it runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "brick-request-client-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("adds nothing to the bundle of a page that does not name it", async () => {
    const client = JSON.stringify(join(import.meta.dir, "../src/client"));
    const bundle = async (name: string) => {
      const entry = join(dir, `${name}.ts`);
      writeFileSync(
        entry,
        `import { ${name} } from ${client}; globalThis.kept = ${name};`,
      );
      const built = await Bun.build({ entrypoints: [entry], minify: true });
      return built.outputs[0]!.text();
    };
    expect(await bundle("createRequestClient")).toContain("traceparent");
    expect(await bundle("createBrickClient")).not.toContain("traceparent");
  });

  const node = Bun.which("node");
  if (!node && process.env.CI) throw new Error("CI must provide node");
  it.skipIf(!node)("does the same on Node", async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "fixtures/request-client-node.ts")],
      outdir: dir,
      naming: "script.mjs",
      target: "node",
      external: ["@effect/sql-sqlite-bun", "drizzle-orm/effect-sqlite-bun"],
    });
    expect(built.success).toBe(true);
    const ran = Bun.spawn([node!, join(dir, "script.mjs")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, errors] = await Promise.all([
      new Response(ran.stdout).text(),
      new Response(ran.stderr).text(),
    ]);
    expect({ out, errors }).toEqual({ out: "done\n", errors: "" });
  });
});
