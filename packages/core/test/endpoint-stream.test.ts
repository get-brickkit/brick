import { expect, it, onTestFinished } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Stream } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as Brick from "../src";
import { waitFor } from "./events-helpers";
import { Signed, track } from "./helpers";

const CHUNK = 64 * 1024;

/** An app whose `POST /up` streams the body to a local folder, and what it saw. */
function uploads(options: Partial<Brick.EndpointDefinition> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "brick-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const files = Brick.Files("uploads", { driver: Brick.s3({ local: dir }) });
  const seen = {
    body: "unset" as unknown,
    received: 0,
    exit: undefined as Exit.Exit<unknown, unknown> | undefined,
  };
  const app = Brick.App({
    services: [Brick.Service("uploads", { files: [files] })],
    requestLogging: false,
    endpoints: [
      {
        method: "POST",
        path: "/up",
        streamBody: true,
        handler: ({ request, body }) => {
          seen.body = body;
          const stream = Stream.fromReadableStream({
            evaluate: () => request.body!,
            onError: (cause) => new Error("The upload broke off", { cause }),
          }).pipe(
            Stream.tap((chunk) =>
              Effect.sync(() => void (seen.received += chunk.byteLength)),
            ),
          );
          return files
            .in("acme")
            .putStream(stream, { maxBytes: 100 * CHUNK })
            .pipe(
              Effect.map(({ size }) => ({ size })),
              Effect.onExit((exit) =>
                Effect.sync(() => void (seen.exit = exit)),
              ),
            );
        },
        ...options,
      },
    ],
  });
  const stored = () =>
    readdirSync(dir, { recursive: true, withFileTypes: true }).filter(
      (entry) => entry.isFile() && !entry.name.startsWith("."),
    );
  return { app, seen, stored };
}

/** A body that sends each chunk only when `next` is called. */
function paced() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (started) => void (controller = started),
  });
  return {
    next: () => controller.enqueue(new Uint8Array(CHUNK)),
    end: () => controller.close(),
    init: { method: "POST", body, duplex: "half" } as RequestInit,
  };
}

for (const host of ["app.listen", "Brick.layer"] as const)
  it(`starts a streamBody handler before the last chunk arrives, under ${host}`, async () => {
    const { app, seen } = uploads();
    let send: (init: RequestInit) => Promise<Response>;
    if (host === "app.listen") {
      const { port } = track(app).listen(0);
      send = (init) => fetch(`http://localhost:${port}/up`, init);
    } else {
      const { handler, dispose } = HttpRouter.toWebHandler(
        Brick.layer(app).pipe(Layer.provideMerge(HttpServer.layerServices)),
        { disableLogger: true },
      );
      onTestFinished(dispose);
      send = (init) => handler(new Request("http://localhost/up", init));
    }
    const { next, end, init } = paced();
    next();
    const answer = send(init);
    for (const sent of [1, 2, 3]) {
      // The next chunk leaves only once the handler has this one.
      await waitFor(() => seen.received === sent * CHUNK);
      if (sent < 3) next();
    }
    end();
    const response = await answer;
    expect(await response.json()).toEqual({ size: 3 * CHUNK });
    expect(seen.body).toBeUndefined();
  });

it("interrupts a streamBody handler whose client leaves, and keeps no file", async () => {
  const { app, seen, stored } = uploads();
  const { port } = track(app).listen(0);
  const { next, init } = paced();
  const client = new AbortController();
  next();
  const answer = fetch(`http://localhost:${port}/up`, {
    ...init,
    signal: client.signal,
  }).catch(() => "left");
  await waitFor(() => seen.received === CHUNK);
  client.abort();
  expect(await answer).toBe("left");
  await waitFor(() => seen.exit !== undefined);
  expect(Exit.isFailure(seen.exit!)).toBe(true);
  expect(stored()).toEqual([]);
});

it("refuses a caller before a streamBody handler starts, and reads nothing", async () => {
  const { app, seen } = uploads({ middleware: [Signed] });
  let pulled = 0;
  const response = await track(app).handle(
    new Request("http://localhost/up", {
      method: "POST",
      body: new ReadableStream(
        { pull: () => void pulled++ },
        { highWaterMark: 0 },
      ),
    }),
  );
  expect(response.status).toBe(401);
  expect([pulled, seen.body]).toEqual([0, "unset"]);
});

it("refuses maxBodyBytes beside streamBody", () => {
  expect(() => uploads({ maxBodyBytes: 10 })).toThrow(
    "Endpoint 'POST /up' sets streamBody and maxBodyBytes",
  );
});
