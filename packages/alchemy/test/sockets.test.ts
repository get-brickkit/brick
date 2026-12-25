import { afterEach, expect, it } from "bun:test";
import { HttpBody, HttpServerResponse } from "effect/http";
import type { HostSockets } from "@brickkit/core/host";
import { closeRefused, socketServer } from "../src/cloudflare/sockets";

/** What workerd's socket was told, for each pair that was made. */
const pairs: unknown[][] = [];
class WebSocketPair {
  0 = {};
  1: object;
  constructor() {
    const calls: unknown[] = [];
    pairs.push(calls);
    this[1] = {
      accept: () => calls.push("accept"),
      close: (...with_: unknown[]) => calls.push(with_),
    };
  }
}
afterEach(() => {
  pairs.length = 0;
  delete (globalThis as { WebSocketPair?: unknown }).WebSocketPair;
});

it("closes a refused connection in the Worker, and holds none in the object", async () => {
  Object.assign(globalThis, { WebSocketPair });
  const refusal = { code: 4401, reason: "SESIÓN_✗" };
  const object = socketServer({
    matches: () => true,
    upgrade: async (request, server) => {
      server.upgrade(request, {
        data: {},
        headers: { "Sec-WebSocket-Protocol": "brick.refused" },
        refusal,
      });
      return undefined;
    },
    open: () => {
      throw new Error("opened");
    },
  } as Partial<HostSockets> as HostSockets);
  const answer = await object.fetch(new Request("http://host/live"));
  expect(answer.status).toBe(403);
  expect(pairs).toEqual([]);

  const sent = closeRefused(HttpServerResponse.fromWeb(answer));
  expect(pairs).toEqual([["accept", [refusal.code, refusal.reason]]]);
  expect(sent.status).toBe(101);
  const raw = (sent.body as HttpBody.Raw).body as Response;
  // Nothing of the object's answer goes on to the client.
  expect([...raw.headers]).toEqual([
    ["sec-websocket-protocol", "brick.refused"],
  ]);
});

it("passes on every other answer of the object", () => {
  const answer = HttpServerResponse.empty({ status: 403 });
  expect(closeRefused(answer)).toBe(answer);
});
