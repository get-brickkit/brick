import { expect, spyOn } from "bun:test";
import { createBrickClient } from "../../core/src/client";
import { Effect, Schema } from "effect";
import * as Brick from "../../core/src";
import {
  chatContract,
  run,
  start,
  waitFor,
} from "../../core/test/socket-helpers";
import { SocketBroker, socket as declareSocket } from "../src";

/**
 * Shared by the in-process and Redis broker tests. Redis trims with
 * `MAXLEN ~`, which keeps short streams whole.
 */
export async function replayScenario(broker?: SocketBroker) {
  const exactTrim = !broker;
  // Unique rooms: another suite replays on the same Redis at the same time.
  const id = crypto.randomUUID();
  const user = `user:${id}`;
  const service = Brick.Service("chat");
  const live = declareSocket(service, {
    name: "live",
    input: { crash: Schema.Null },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    replay: { keep: 3, maxAgeMs: 60_000 },
    rooms: () => Effect.succeed([user]),
    join: () => Effect.succeed(true),
    handlers: { crash: () => Effect.die(new Error("crash")) },
  });
  const socket = createBrickClient({
    baseUrl: start({
      services: [service],
      prefix: "/api",
      ...(broker ? { sockets: { broker } } : {}),
    }),
    contract: chatContract<{ crash: null }>("/api/chat/live"),
  }).chat.live.connect({ reconnect: { minDelayMs: 5, maxDelayMs: 20 } });
  const received: string[] = [];
  const gaps: string[] = [];
  socket.on("message", (text) => received.push(text));
  socket.onGap((room) => gaps.push(room));
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const [one, two] = [`doc:${id}-1`, `doc:${id}-2`];
    await socket.ready;
    await socket.join(one);
    await socket.join(two);
    await run(live.emit(one, "message", "a1"));
    await run(live.emit(two, "message", "b1"));
    await run(live.emit(user, "message", "u1"));
    await waitFor(() => received.length === 3);
    socket.onStatus((status) => {
      if (status !== "reconnecting") return;
      // Missed while away: the first room fits in the kept history; the second overflows it when the broker trims exactly.
      void run(
        Effect.gen(function* () {
          yield* live.emit(one, "message", "a2");
          yield* live.emit(one, "message", "a3");
          for (const n of [2, 3, 4, 5])
            yield* live.emit(two, "message", `b${n}`);
        }),
      );
    });
    const reconnected = new Promise<void>((resolve) =>
      socket.onReconnect(resolve),
    );
    socket.send("crash", null);
    await reconnected;
    const missed = exactTrim
      ? ["a2", "a3"]
      : ["a2", "a3", "b2", "b3", "b4", "b5"];
    const gapped = exactTrim ? [two, user].toSorted() : [user];
    await waitFor(
      () =>
        received.length === 3 + missed.length && gaps.length === gapped.length,
    );
    await run(live.emit(two, "message", "b6"));
    await run(live.emit(one, "message", "a4"));
    await waitFor(() => received.length === 5 + missed.length);
    // Nothing else may arrive: give a stray replay time to show up.
    await Bun.sleep(50);
    expect(received).toEqual(["a1", "b1", "u1", ...missed, "b6", "a4"]);
    expect(gaps.toSorted()).toEqual(gapped);
  } finally {
    socket.close();
    log.mockRestore();
  }
}
