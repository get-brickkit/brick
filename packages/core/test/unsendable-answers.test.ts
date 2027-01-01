import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
  type Mock,
} from "bun:test";
import { Effect } from "effect";
import { HttpEffect, HttpServerResponse } from "effect/http";
import * as Brick from "../src";
import { get, track } from "./helpers";

const COOKIE = "a=b\u0001c";
const withCookies = (...values: string[]) => {
  const headers = new Headers();
  for (const value of values) headers.append("set-cookie", value);
  return new Response("x", { headers });
};
type Reply = () => Effect.Effect<any, never, any>;
const before =
  (
    change: (
      response: HttpServerResponse.HttpServerResponse,
    ) => HttpServerResponse.HttpServerResponse,
  ): Reply =>
  () =>
    Effect.as(
      HttpEffect.appendPreResponseHandler((_, response) =>
        Effect.sync(() => change(response)),
      ),
      { ok: true },
    );

const REPLIES: [string, Reply][] = [
  ["a cookie value", () => Effect.succeed(withCookies(COOKIE))],
  ["a cookie path", () => Effect.succeed(withCookies("a=b; Path=/\u00e9"))],
  ["the second cookie", () => Effect.succeed(withCookies("a=b", COOKIE))],
  [
    "a header of a pre-response handler",
    before((response) =>
      HttpServerResponse.setHeader(response, "x-name", "\u20ac"),
    ),
  ],
  [
    "a cookie of a pre-response handler",
    before((response) =>
      HttpServerResponse.setCookieUnsafe(response, "a", "b", {
        path: "/\u0001",
      }),
    ),
  ],
];

let logged: Mock<typeof console.error>;
beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => logged.mockRestore());

/** The answer, or a failure of the test when there is none. */
const soon = async (answer: Promise<Response>) => {
  const response = await Promise.race([
    answer,
    Bun.sleep(2000).then(() => undefined),
  ]);
  if (!response) throw new Error("no answer");
  return response;
};
const expectError = async (response: Response) => {
  expect(response.status).toBe(500);
  expect(response.headers.get("set-cookie")).toBeNull();
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toBeTruthy();
  expect(response.headers.get("x-trace-id")).toBeTruthy();
  expect(await response.json()).toMatchObject({
    name: "InternalServerError",
    code: "INTERNAL_SERVER_ERROR",
    status: 500,
    requestId,
  });
  const lines = logged.mock.calls.map((call) => Bun.inspect(call));
  expect(lines.filter((line) => line.includes(requestId!))).not.toBeEmpty();
};

/** An app whose action `/api/s/go` and endpoint `/go` answer with `reply`. */
const make = (reply: Reply, options: Partial<Brick.AppOptions> = {}) => {
  const service = Brick.Service("s");
  service.action({ name: "go", method: "GET", execute: reply });
  service.action({
    name: "ok",
    method: "GET",
    execute: () => Effect.succeed({ ok: true }),
  });
  return Brick.App({
    services: [service],
    requestLogging: false,
    endpoints: [{ method: "GET", path: "/go", handler: reply }],
    ...options,
  } as Brick.AppOptions);
};

describe("an answer whose head cannot be sent", () => {
  for (const [name, reply] of REPLIES)
    for (const path of ["/api/s/go", "/go"])
      it(`is the logged 500 for ${name} at ${path}`, async () => {
        const app = track(make(reply));
        // The first request goes through the router, the next one of an action does not.
        for (const _ of [1, 2]) await expectError(await soon(get(app, path)));
        expect((await soon(get(app, "/api/s/ok"))).status).toBe(200);
      });

  it("is the 500 with telemetry on too", async () => {
    for (const [, reply] of REPLIES) {
      const app = track(make(reply, { telemetry: true }));
      for (const _ of [1, 2])
        await expectError(await soon(get(app, "/api/s/go")));
    }
  });

  it("tells onError, and keeps the headers of CORS", async () => {
    const errors: unknown[] = [];
    const app = track(
      make(() => Effect.succeed(withCookies(COOKIE)), {
        cors: { origin: "https://shop.example" },
        onError: ({ error }: { error: unknown }) =>
          Effect.sync(() => void errors.push(error)),
      } as Partial<Brick.AppOptions>),
    );
    for (const _ of [1, 2]) {
      const response = await soon(
        get(app, "/api/s/go", { origin: "https://shop.example" }),
      );
      expect(response.headers.get("access-control-allow-origin")).toBe(
        "https://shop.example",
      );
      await expectError(response);
    }
    expect(errors).toHaveLength(2);
  });

  it("cancels the body that is not sent", async () => {
    let cancelled = 0;
    const app = track(
      make(() =>
        Effect.sync(
          () =>
            new Response(
              new ReadableStream({ cancel: () => void cancelled++ }),
              { headers: { "set-cookie": COOKIE } },
            ),
        ),
      ),
    );
    for (const _ of [1, 2])
      await expectError(await soon(get(app, "/api/s/go")));
    expect(cancelled).toBe(2);
  });

  it("sends a good cookie, and a stream, as before", async () => {
    const app = track(
      make(() =>
        Effect.sync(() => {
          const response = new Response(new Blob(["abc"]).stream());
          response.headers.append("set-cookie", "a=b; Path=/; HttpOnly");
          response.headers.append("set-cookie", "c=d");
          return response;
        }),
      ),
    );
    for (const _ of [1, 2]) {
      const response = await soon(get(app, "/api/s/go"));
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual([
        "a=b; Path=/; HttpOnly",
        "c=d",
      ]);
      expect(await response.text()).toBe("abc");
    }
  });
});
