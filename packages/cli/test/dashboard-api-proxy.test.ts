import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { DashboardApi } from "../dashboard/api";

/** A dashboard server that answers every request with `answer`, and records what it was asked. */
const serving = (answer: Response) => {
  const seen: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
  }> = [];
  // The browser's client resolves a relative address against the page; this one needs a base.
  const client = HttpClient.make((request) => {
    const body =
      request.body._tag === "Uint8Array"
        ? new TextDecoder().decode(request.body.body)
        : "";
    seen.push({
      url: request.url,
      method: request.method,
      headers: { ...request.headers },
      body,
    });
    return Effect.succeed(HttpClientResponse.fromWeb(request, answer));
  }).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl("http://dashboard")),
  );
  const api = Effect.gen(function* () {
    return yield* DashboardApi;
  }).pipe(
    Effect.provide(
      DashboardApi.layerHttp.pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      ),
    ),
  );
  return { seen, api };
};

describe("DashboardApi.proxy", () => {
  it("sends the call through /api/proxy and answers with whatever the app said", async () => {
    const { seen, api } = serving(
      new Response('{"error":"nope"}', {
        status: 404,
        headers: { "x-trace-id": "t1", "content-type": "application/json" },
      }),
    );
    const response = await Effect.runPromise(
      api.pipe(
        Effect.flatMap((service) =>
          service.proxy({
            method: "post",
            url: "http://localhost:4000/pages?x=1",
            headers: { "content-type": "application/json" },
            body: '{"a":1}',
            cookie: "session=s1",
          }),
        ),
      ),
    );
    // A 404 from the app is an answer, not a failure of the dashboard.
    expect(response.status).toBe(404);
    expect(response.body).toBe('{"error":"nope"}');
    expect(
      response.headers.find((header) => header.name === "x-trace-id")?.value,
    ).toBe("t1");
    expect(response.durationMs).toBeGreaterThanOrEqual(0);

    const call = seen[0]!;
    expect(call.method).toBe("POST");
    const url = new URL(call.url, "http://dashboard");
    expect(url.pathname).toBe("/api/proxy");
    expect(url.searchParams.get("url")).toBe("http://localhost:4000/pages?x=1");
    expect(url.searchParams.get("cookie")).toBe("session=s1");
    expect(call.headers["content-type"]).toContain("application/json");
    expect(call.body).toBe('{"a":1}');
  });

  it("leaves the cookie off when none was typed", async () => {
    const { seen, api } = serving(new Response("ok"));
    await Effect.runPromise(
      api.pipe(
        Effect.flatMap((service) =>
          service.proxy({
            method: "get",
            url: "http://localhost:4000/",
            headers: {},
          }),
        ),
      ),
    );
    expect(
      new URL(seen[0]!.url, "http://dashboard").searchParams.has("cookie"),
    ).toBe(false);
  });
});

describe("DashboardApi.app", () => {
  it("sends the caller's content type with the body, not text/plain", async () => {
    const { seen, api } = serving(new Response("{}", { status: 200 }));
    await Effect.runPromise(
      api.pipe(
        Effect.flatMap((service) =>
          service.app("/api/pages/query", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: '{"limit":20}',
          }),
        ),
      ),
    );
    const call = seen[0]!;
    expect(call.url).toContain("/app/api/pages/query");
    expect(call.headers["content-type"]).toContain("application/json");
    expect(call.body).toBe('{"limit":20}');
  });
});
