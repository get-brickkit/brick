import { expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { Context, Effect, Result, Schema } from "effect";
import * as Brick from "../src";
import { issuesOf } from "../src/validation-issues";
import { track } from "./helpers";
import { twilioSignature, webhook } from "../../webhooks/src";

// A body is read before middleware runs and before a webhook's signature is
// known, so anyone can send these. Read in one pass they take well under half a
// second; with a pass per field they take many seconds.
const FIELDS = 30_000;
const CPU_LIMIT_MS = 2_500;
const TIMEOUT_MS = 60_000;

const names = Array.from({ length: FIELDS }, (_, index) => `field${index}`);
const FORM = "application/x-www-form-urlencoded";

const cpuOf = async <A>(run: () => Promise<A>) => {
  const start = process.cpuUsage();
  const result = await run();
  const { user, system } = process.cpuUsage(start);
  return { result, ms: (user + system) / 1000 };
};

class Actor extends Context.Service<Actor, { readonly id: string }>()(
  "body-cost/Actor",
) {}

const closedApp = () => {
  const auth = Brick.Middleware({
    provides: Actor,
    error: Brick.Unauthorized,
    resolve: () =>
      Effect.fail(new Brick.Unauthorized({ message: "Sign in first" })),
  });
  const service = Brick.Service("notes", { middleware: [auth] });
  service.action({
    name: "create",
    method: "POST",
    input: Schema.Struct({ title: Schema.String }),
    strict: false,
    execute: () => Effect.succeed({}),
  });
  return track(Brick.App({ services: [service], requestLogging: false }));
};

const post = (path: string, body: BodyInit, type?: string) =>
  new Request(`http://localhost/api/${path}`, {
    method: "POST",
    body,
    ...(type && { headers: { "content-type": type } }),
  });

it(
  "refuses a caller who is not signed in quickly, however many fields a form has",
  async () => {
    const app = closedApp();
    const multipart = new FormData();
    multipart.append("title", "x");
    for (const name of names) multipart.append(name, "1");
    const urlencoded = `title=x&${names.map((name) => `${name}=1`).join("&")}`;

    for (const request of [
      post("notes/create", urlencoded, FORM),
      post("notes/create", multipart),
    ]) {
      const { result, ms } = await cpuOf(() => app.handle(request));
      expect(result.status).toBe(401);
      expect(ms).toBeLessThan(CPU_LIMIT_MS);
    }
  },
  TIMEOUT_MS,
);

it(
  "words a body's unknown keys quickly, absent keys first",
  async () => {
    const input = Object.fromEntries(
      Array.from({ length: 200_000 }, (_, index) => [`field${index}`, 1]),
    );
    const error = Result.getOrThrow(
      Result.flip(
        Schema.decodeUnknownResult(Schema.Struct({ title: Schema.String }), {
          errors: "all",
          onExcessProperty: "error",
        })(input),
      ),
    );
    // Only the wording is timed: reading and sending this many issues takes longer.
    const { result, ms } = await cpuOf(async () => issuesOf(error, input));
    expect(result.slice(0, 2)).toEqual([
      { path: "/title", message: "Expected required property" },
      { path: "/field0", message: "Unexpected property" },
    ]);
    expect(result).toHaveLength(200_001);
    expect(ms).toBeLessThan(CPU_LIMIT_MS);
  },
  TIMEOUT_MS,
);

it(
  "checks a Twilio signature quickly, however many fields the form has",
  async () => {
    const url = "https://example.com/api/calls/status";
    const service = Brick.Service("calls");
    webhook(service, {
      name: "status",
      verify: twilioSignature({ authToken: "token", url }),
      replay: false,
      input: Schema.Unknown,
      execute: () => Effect.void,
    });
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const send = (body: string, signature: string) => {
      const request = post("calls/status", body, FORM);
      request.headers.set("x-twilio-signature", signature);
      return app.handle(request);
    };

    const { result, ms } = await cpuOf(() =>
      send(names.map((name) => `${name}=1`).join("&"), "forged"),
    );
    expect(result.status).toBe(401);
    expect(ms).toBeLessThan(CPU_LIMIT_MS);

    // Names sorted, then each distinct value of a repeated name, sorted.
    const signed = createHmac("sha1", "token")
      .update(`${url}a1b1b2`)
      .digest("base64");
    expect((await send("b=2&a=1&b=1&b=2", signed)).status).toBe(200);

    // Twilio signs a repeated value once, so a caught delivery can be padded with copies.
    const padded = await cpuOf(() =>
      send(`a=1&b=1${"&b=2".repeat(200_000)}`, signed),
    );
    expect(padded.result.status).toBe(200);
    expect(padded.ms).toBeLessThan(CPU_LIMIT_MS);
  },
  TIMEOUT_MS,
);

it("keeps a repeated form field as a list, in the order it was sent", async () => {
  const service = Brick.Service("tags");
  service.action({
    name: "echo",
    method: "POST",
    public: true,
    input: Schema.Struct({
      tag: Schema.Array(Schema.String),
      one: Schema.String,
    }),
    output: Schema.Struct({
      tag: Schema.Array(Schema.String),
      one: Schema.String,
    }),
    execute: ({ input }) => Effect.succeed(input),
  });
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  const multipart = new FormData();
  for (const [name, value] of [
    ["tag", "b"],
    ["one", "1"],
    ["tag", "a"],
    ["tag", "b"],
  ] as const)
    multipart.append(name, value);
  for (const request of [
    post("tags/echo", "tag=b&one=1&tag=a&tag=b", FORM),
    post("tags/echo", multipart),
  ])
    expect(await (await app.handle(request)).json()).toEqual({
      tag: ["b", "a", "b"],
      one: "1",
    });
});
