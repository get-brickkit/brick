import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../../core/src";
import { BrickSocketError, createBrickClient } from "../../core/src/client";
import {
  chatContract,
  start,
  upgradeStatus,
  waitFor,
} from "../../core/test/socket-helpers";
import { localBroker, socket } from "../src";

class Actor extends Context.Service<Actor, { id: string }>()(
  "test/refused/Actor",
) {}

class SessionExpired extends Schema.TaggedError<SessionExpired>()(
  "SessionExpired",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}
class Busy extends Schema.TaggedError<Busy>()(
  "Busy",
  { message: Schema.String },
  { httpApiStatus: 429 },
) {}
class Wordy extends Schema.TaggedError<Wordy>()(
  "Wordy",
  { message: Schema.String },
  { httpApiStatus: 403, brickCode: "W".repeat(200) },
) {}

const PATH = "/v2/chat/live";
const contract = chatContract<{ say: string }>(PATH);
const clients: { close(): void }[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

/** An app whose bearer token picks what happens to the upgrade, and a record of what ran. */
function serve(options: { allowedOrigins?: string[] } = {}) {
  const ran: string[] = [];
  const tokens = new Map<
    string,
    () => Effect.Effect<
      { id: string },
      SessionExpired | Busy | Brick.Unauthorized
    >
  >([
    ["Bearer good", () => Effect.succeed({ id: "good" })],
    ["Bearer banned", () => Effect.succeed({ id: "banned" })],
    ["Bearer wordy", () => Effect.succeed({ id: "wordy" })],
    ["Bearer expired", () => Effect.fail(new SessionExpired({ message: "x" }))],
    ["Bearer busy", () => Effect.fail(new Busy({ message: "x" }))],
    ["Bearer broken", () => Effect.die(new Error("broken"))],
  ]);
  const inner = localBroker();
  const service = Brick.Service("chat", {
    middleware: [
      Brick.Middleware({
        provides: Actor,
        error: [Brick.Unauthorized, SessionExpired, Busy],
        resolve: ({ request }) => {
          ran.push("middleware");
          const resolve =
            tokens.get(request.headers.get("authorization") ?? "") ??
            (() =>
              Effect.fail(
                new Brick.Unauthorized({ message: "Sign in at /secret" }),
              ));
          return resolve();
        },
      }),
    ],
  });
  const note = (callback: string) => () =>
    Effect.sync(() => ran.push(callback));
  socket(service, {
    name: "live",
    ...options,
    input: { say: Schema.String },
    output: { message: Schema.String },
    guard: function* () {
      const { id } = yield* Actor;
      if (id === "banned")
        return yield* new Brick.Forbidden({ message: "Banned" });
      if (id === "wordy") return yield* new Wordy({ message: "x" });
    },
    rooms: () => Effect.sync(() => (ran.push("rooms"), ["user:1"])),
    join: () => Effect.sync(() => (ran.push("join"), true)),
    open: note("open") as never,
    close: note("close") as never,
    handlers: { say: note("say") as never },
  });
  const url = start({
    services: [service],
    sockets: {
      broker: {
        ...inner,
        subscribe: (...args) => (
          ran.push("subscribe"),
          inner.subscribe(...args)
        ),
      },
    },
  });
  return { url, ran, tokens };
}

/** The typed client of `url`, and everything its listeners were told. */
function connect(url: string, token?: () => string) {
  const live = createBrickClient({ baseUrl: url, contract }).chat.live.connect({
    ...(token && { token }),
    reconnect: { minDelayMs: 5, maxDelayMs: 10 },
  });
  clients.push(live);
  const errors: BrickSocketError[] = [];
  const closes: { code: number; reason: string }[] = [];
  const statuses: string[] = [];
  live.onError((error) => errors.push(error));
  live.onClose((info) => closes.push(info));
  live.onStatus((status) => statuses.push(status));
  return { live, errors, closes, statuses };
}

/** A hand-written client that offers `protocols`: what it was told, and which protocol the server chose. */
async function dial(
  url: string,
  protocols: string[],
  onOpen?: (ws: WebSocket) => void,
) {
  const ws = new WebSocket(url.replace(/^http/, "ws") + PATH, protocols);
  let chosen: string | undefined;
  ws.onopen = () => {
    chosen = ws.protocol;
    onOpen?.(ws);
  };
  const { code, reason } = await new Promise<CloseEvent>((resolve) => {
    ws.onclose = resolve;
  });
  return { chosen, code, reason };
}

describe("a refused socket", () => {
  for (const [name, token, close] of [
    ["no credentials", undefined, [4401, "UNAUTHORIZED"]],
    ["a declared 401", "expired", [4401, "SESSION_EXPIRED"]],
    ["a guard", "banned", [4403, "FORBIDDEN"]],
    ["a code too long for a close frame", "wordy", [4403, "FORBIDDEN"]],
  ] as const)
    it(`rejects ready once, with a code: ${name}`, async () => {
      const { url, ran } = serve();
      const { live, errors, closes, statuses } = connect(
        url,
        token && (() => token),
      );
      const [code, reason] = close;
      const error = await live.ready.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(error).toBeInstanceOf(BrickSocketError);
      expect(error).toMatchObject({ kind: "refused", code: reason });
      // Longer than the longest backoff: a retry would show.
      await Bun.sleep(50);
      expect(errors).toEqual([error as BrickSocketError]);
      expect(closes).toEqual([{ code, reason }]);
      expect(statuses).toEqual(["closed"]);
      expect(ran).toEqual(["middleware"]);
    });

  it("runs no callback, reads no message and enters no room", async () => {
    const { url, ran } = serve();
    const frames = ["$join", "say"].map((event) =>
      JSON.stringify({ event, data: { room: "doc:1" } }),
    );
    expect(
      await dial(url, ["brick.v1", "brick.refused"], (ws) => {
        for (const frame of frames) ws.send(frame);
      }),
    ).toEqual({ chosen: "brick.refused", code: 4401, reason: "UNAUTHORIZED" });
    await Bun.sleep(20);
    expect(ran).toEqual(["middleware"]);
  });

  for (const [name, answers, asked] of [
    ["a new token", ["expired", "good"], 3],
    ["a refresh that fails once", ["expired", undefined, "good"], 3],
  ] as const)
    it(`connects again with ${name}`, async () => {
      const { url } = serve();
      let calls = 0;
      const { live, errors, closes, statuses } = connect(url, () => {
        const token = answers[Math.min(calls++, answers.length - 1)];
        if (!token) throw new Error("offline");
        return token;
      });
      await live.ready;
      expect(closes).toEqual([{ code: 4401, reason: "SESSION_EXPIRED" }]);
      expect(statuses).toEqual(["reconnecting", "open"]);
      expect(errors).toEqual([]);
      expect(calls).toBe(asked);
    });

  it("stops when each new token is refused as well", async () => {
    const { url, ran } = serve();
    let calls = 0;
    const { live, errors, closes } = connect(url, () => `bad${calls++}`);
    await expect(live.ready).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await Bun.sleep(50);
    expect(ran).toEqual(Array(4).fill("middleware"));
    expect(closes).toHaveLength(4);
    expect(errors).toHaveLength(1);
  });

  it("stays closed when the app closes it while the token is asked again", async () => {
    const { url, ran } = serve();
    const again = Promise.withResolvers<string>();
    let calls = 0;
    const live = createBrickClient({
      baseUrl: url,
      contract,
    }).chat.live.connect({
      token: () => (calls++ ? again.promise : "expired"),
      reconnect: { minDelayMs: 5, maxDelayMs: 10 },
    });
    await waitFor(() => calls === 2);
    live.close();
    again.resolve("good");
    await expect(live.ready).rejects.toMatchObject({ kind: "connection" });
    await Bun.sleep(50);
    expect(live.status).toBe("closed");
    expect(ran).toEqual(["middleware"]);
  });

  it("ends a client whose session is gone when it reconnects", async () => {
    const { url, tokens } = serve();
    let token = "good";
    const { live, errors, closes, statuses } = connect(url, () => token);
    await live.ready;
    token = "expired";
    tokens.set("Bearer good", () => Effect.die(new Error("not asked again")));
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      // The handler's context dies, which closes 1011: the client retries that.
      live.send("say", "hi");
      await waitFor(() => live.status === "closed");
    } finally {
      log.mockRestore();
    }
    expect(closes.map(({ code }) => code)).toEqual([1011, 4401]);
    expect(errors.map(({ code }) => code)).toEqual(["SESSION_EXPIRED"]);
    expect(statuses).toEqual(["open", "reconnecting", "closed"]);
  });
});

describe("an upgrade that stays HTTP", () => {
  const offered = (token?: string) => ({
    "sec-websocket-protocol": ["brick.v1", "brick.refused"]
      .concat(token ? `brick.token.${token}` : [])
      .join(", "),
  });

  it("for a client that does not offer brick.refused, or from an origin that is not allowed", async () => {
    const { url, ran } = serve({ allowedOrigins: ["https://app.test"] });
    expect(await upgradeStatus(url + PATH)).toBe(403);
    // The clients of 0.16 to 0.18.2, which retry: a token that is stale for a moment must not stop them.
    expect(
      await upgradeStatus(url + PATH, {
        "sec-websocket-protocol": "brick.v1, brick.token.expired",
      }),
    ).toBe(403);
    expect(ran.splice(0)).toEqual(["middleware", "middleware"]);
    expect(
      await upgradeStatus(url + PATH, {
        ...offered(),
        origin: "https://attacker.test",
      }),
    ).toBe(403);
    expect(ran).toEqual([]);
  });

  it("for a rate limit, a defect and an unknown path, which the client retries", async () => {
    const { url } = serve();
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await upgradeStatus(url + PATH, offered("busy"))).toBe(500);
      expect(await upgradeStatus(url + PATH, offered("broken"))).toBe(500);
      expect(await upgradeStatus(url + "/v2/chat/gone", offered())).toBe(404);
      const { live, closes } = connect(url, () => "broken");
      await waitFor(() => closes.length > 1);
      expect(closes[0]!.code).toBe(1006);
      expect(live.status).toBe("reconnecting");
    } finally {
      log.mockRestore();
    }
  });
});

describe("a client without a token", () => {
  /** A server that notes what each upgrade offered, and answers it with `upgrade`. */
  async function offers(
    upgrade: (
      offered: boolean,
      bun: Bun.Server<undefined>,
      r: Request,
    ) => boolean,
    until: number,
    token?: () => string,
  ) {
    const seen: boolean[] = [];
    const sockets: Bun.ServerWebSocket<undefined>[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(request, bun) {
        const offered = request.headers.has("sec-websocket-protocol");
        seen.push(offered);
        return upgrade(offered, bun, request)
          ? undefined
          : new Response(null, { status: 502 });
      },
      // Every connection that opened drops, so the client comes back.
      websocket: {
        open: (ws) => {
          sockets.push(ws);
          setTimeout(() => ws.close(1011), 5);
        },
        message() {},
      },
    });
    const { live } = connect(`http://localhost:${server.port}`, token);
    try {
      await waitFor(() => seen.length >= until);
      return { seen: seen.slice(0, until), opened: sockets.length };
    } finally {
      live.close();
      await server.stop(true);
    }
  }

  // Bun's client accepts an answer without the subprotocol it offered. A browser does not: the 502 stands for that.
  const stripped = (offered: boolean, bun: Bun.Server<undefined>, r: Request) =>
    !offered && bun.upgrade(r);

  it("connects without the subprotocol when a proxy loses it, and stays so once open", async () => {
    const { seen, opened } = await offers(stripped, 4);
    expect(seen).toEqual([true, false, false, false]);
    expect(opened).toBeGreaterThanOrEqual(2);
  });

  it("offers the subprotocol again after an open, and in turn while nothing opens", async () => {
    const open = await offers((_, bun, r) => bun.upgrade(r), 3);
    expect(open.seen).toEqual([true, true, true]);
    const down = await offers(() => false, 4);
    expect(down.seen).toEqual([true, false, true, false]);
  });

  it("does not change what a client with a token offers", async () => {
    const { seen } = await offers(stripped, 3, () => "good");
    expect(seen).toEqual([true, true, true]);
  });
});
