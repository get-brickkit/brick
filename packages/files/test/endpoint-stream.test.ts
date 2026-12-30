import { expect, it, onTestFinished, spyOn } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Stream } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as Brick from "../../core/src";
import { files, s3 } from "../src";
import { waitFor } from "../../core/test/events-helpers";
import { Signed, track } from "../../core/test/helpers";

const CHUNK = 64 * 1024;

/** An app whose `POST /up` streams the body to a local folder, and what it saw. */
function uploads(options: Partial<Brick.EndpointDefinition> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "brick-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const uploaded = files("uploads", { driver: s3({ local: dir }) });
  const seen = {
    body: "unset" as unknown,
    received: 0,
    exit: undefined as Exit.Exit<unknown, unknown> | undefined,
  };
  const app = Brick.App({
    services: [Brick.Service("uploads", { uses: [uploaded] })],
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
          return uploaded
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

it("keeps an upload whose handler stops reading for longer than Bun's 10 seconds", async () => {
  const { app } = uploads({
    handler: ({ request }) =>
      Effect.promise(async () => {
        let size = 0;
        for await (const chunk of request.body!) {
          if (size === 0) await Bun.sleep(13_000);
          size += chunk.byteLength;
        }
        return { size };
      }),
  });
  const { port } = track(app).listen(0);
  const size = 20 * 1024 * 1024;
  const response = await fetch(`http://localhost:${port}/up`, {
    method: "POST",
    body: new Uint8Array(size),
  });
  expect(await response.json()).toEqual({ size });
}, 30_000);

it("gives 60 idle seconds only to a caller that reaches a streamBody handler", async () => {
  const { app } = uploads({ middleware: [Signed] });
  const server = track(app).listen(0) as unknown as Bun.Server<unknown>;
  const timeout = spyOn(server, "timeout");
  const send = (headers: Record<string, string>) =>
    fetch(`http://localhost:${server.port}/up`, {
      method: "POST",
      body: "bytes",
      headers,
    });
  expect((await send({})).status).toBe(401);
  expect(timeout).not.toHaveBeenCalled();
  expect((await send({ "x-user": "u1" })).status).toBe(200);
  expect(timeout.mock.calls.map(([, seconds]) => seconds)).toEqual([60]);
});
