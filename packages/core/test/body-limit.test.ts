import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { brick, resetGlobalRegistry } from "../src";
import { track } from "./helpers";

const LIMIT = 64 * 1024;
const chunk = new TextEncoder().encode("a".repeat(16_384));

/** A body of `chunks` chunks that declares no length, and how many were pulled. */
function streamed(chunks: number) {
  const state = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled += 1;
      if (state.pulled > chunks) controller.close();
      else controller.enqueue(chunk);
    },
  });
  return { body, state };
}

function serve(maxBodyBytes: number | null = LIMIT) {
  resetGlobalRegistry();
  const seen: { body: unknown; used: boolean; text: string }[] = [];
  const app = track(
    brick({
      services: [],
      requestLogging: false,
      endpoints: [
        {
          method: "POST",
          path: "/hook",
          ...(maxBodyBytes !== null && { maxBodyBytes }),
          handler: ({ body, request }) =>
            Effect.gen(function* () {
              const used = request.bodyUsed;
              seen.push({
                body,
                used,
                text: yield* Effect.promise(() => request.text()),
              });
              return "ok";
            }),
        },
      ],
    }),
  );
  return { app, seen };
}

const post = (init: RequestInit, headers: Record<string, string> = {}) =>
  new Request("http://localhost/hook", {
    method: "POST",
    headers: { "content-type": "text/plain", ...headers },
    ...init,
  });

describe("an endpoint's maxBodyBytes", () => {
  it("refuses a body that declares more, before the handler runs", async () => {
    const { app, seen } = serve();
    const response = await app.handle(
      post(
        { body: "a".repeat(LIMIT + 1) },
        { "content-length": String(LIMIT + 1) },
      ),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      message: `Request body exceeds ${LIMIT} bytes`,
      status: 413,
    });
    expect(response.headers.get("x-trace-id")).toBeTruthy();
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(seen).toEqual([]);
  });

  it("cuts a chunked body off once it passes the limit, without reading it all", async () => {
    const { app, seen } = serve();
    const { body, state } = streamed(100);
    const response = await app.handle(
      post({ body, duplex: "half" } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(state.pulled).toBeLessThan(10);
    expect(seen).toEqual([]);
  });

  it("serves a body at exactly the limit, with the handler's request still unread", async () => {
    const { app, seen } = serve();
    const { body } = streamed(4);
    const response = await app.handle(
      post({ body, duplex: "half" } as RequestInit),
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.used).toBe(false);
    expect((seen[0]!.body as string).length).toBe(LIMIT);
    expect(seen[0]!.text).toBe(seen[0]!.body as string);
  });

  it("refuses a body one byte over the limit", async () => {
    const { app } = serve();
    const { body } = streamed(4);
    const over = new Request("http://localhost/hook", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: new ReadableStream<Uint8Array>({
        async start(controller) {
          const reader = body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.enqueue(new Uint8Array([97]));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect((await app.handle(over)).status).toBe(413);
  });

  it("does not cap a body without it", async () => {
    const { app, seen } = serve(null);
    const { body } = streamed(20);
    const response = await app.handle(
      post({ body, duplex: "half" } as RequestInit),
    );
    expect(response.status).toBe(200);
    expect((seen[0]!.body as string).length).toBe(20 * 16_384);
  });

  it("refuses a maxBodyBytes that is not a positive integer, also from app.endpoint", () => {
    const { app } = serve();
    for (const maxBodyBytes of [0, -1, 1.5, Number.NaN, Infinity])
      expect(() =>
        app.endpoint({
          method: "POST",
          path: "/bad",
          maxBodyBytes,
          handler: () => Effect.succeed("ok"),
        }),
      ).toThrow(
        "Endpoint 'POST /bad': maxBodyBytes must be a positive integer.",
      );
  });
});
