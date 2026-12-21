import { afterEach } from "bun:test";
import type { BrickClientSocket } from "../src/client";
import { Effect } from "effect";
import * as Brick from "../src";
import { track } from "./helpers";

/** A socket call as a promise: `await run(live.emit("doc:1", "message", "hi"))`. */
export const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect);

/** Polls `check` until it holds, and throws if it does not within `ms`. */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  ms = 2000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await Bun.sleep(5);
  }
}

const sockets: WebSocket[] = [];
afterEach(() => {
  for (const ws of sockets.splice(0)) ws.close();
});

/** Opens a WebSocket (Bun takes headers), closed after each test. */
export function openSocket(
  url: string,
  headers?: Record<string, string>,
): Promise<WebSocket> {
  // Bun's WebSocket takes headers; the DOM type doesn't know them.
  const ws = new WebSocket(
    url.replace(/^http/, "ws"),
    (headers ? { headers } : undefined) as any,
  );
  sockets.push(ws);
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve(ws);
    ws.onerror = reject;
  });
}

/** Serves the services over a real listener, stopped after the test. Returns the base URL. */
export function start(
  options: Pick<Brick.AppOptions, "services" | "sockets" | "prefix" | "layer">,
) {
  const app = track(
    Brick.App({
      prefix: "/v2",
      docs: false,
      requestLogging: false,
      ...options,
    }),
  );
  return `http://localhost:${app.listen(0).port}`;
}

/** The JSON the contract of a socket carries for a string payload, as `@brickkit/core`'s codegen writes it. */
export const stringSchema = { __brick_kind: "String", type: "string" };

/** The browser contract of the `chat.live` socket, mounted at `path`, whose only output is `message: string`. */
export function chatContract<TInput>(path: string): {
  chat: { live: BrickClientSocket<TInput, { message: string }> };
} {
  return {
    chat: {
      live: {
        kind: "socket",
        name: "live",
        serviceName: "chat",
        config: { path },
        output: { message: stringSchema },
      },
    },
  };
}

/** The HTTP status a WebSocket upgrade of `url` is answered with. */
export async function upgradeStatus(
  url: string,
  headers: Record<string, string> = {},
) {
  const response = await fetch(url, {
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      ...headers,
    },
  });
  return response.status;
}

/** The next frame of `ws`, parsed. */
export function message(ws: WebSocket): Promise<unknown> {
  return new Promise((resolve) =>
    ws.addEventListener(
      "message",
      ({ data }) => resolve(JSON.parse(String(data))),
      { once: true },
    ),
  );
}

/** The close code of `ws`, once it closes. */
export function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve) =>
    ws.addEventListener("close", ({ code }) => resolve(code), { once: true }),
  );
}
