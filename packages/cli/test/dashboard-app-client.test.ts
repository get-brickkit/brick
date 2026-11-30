import { describe, expect, it } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { DashboardApi, type DashboardApiShape } from "../dashboard/api";
import { appJson } from "../dashboard/app-client";

describe("appJson", () => {
  it("names the url that was requested when the body does not decode", async () => {
    const requested: string[] = [];
    const api = Layer.succeed(DashboardApi, {
      app: (path: string) => {
        requested.push(path);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            HttpClientRequest.get("/app"),
            new Response("not json"),
          ),
        );
      },
    } as unknown as DashboardApiShape);
    const error = await Effect.runPromise(
      appJson("api/x", Schema.Struct({ a: Schema.Number })).pipe(
        Effect.flip,
        Effect.provide(api),
      ),
    );
    expect(requested).toEqual(["api/x"]);
    // The proxy request goes to /app/api/x, whichever way the path was written.
    expect(error.url).toBe("/app/api/x");
  });
});
