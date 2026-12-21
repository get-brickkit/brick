import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import * as Brick from "../src";
import { track } from "./helpers";

beforeEach(() => Brick.spanStore.clear());

class Tenants extends Context.Service<
  Tenants,
  { secretOf: (tenant: string) => Effect.Effect<string | undefined, Error> }
>()("test/Tenants") {}

const SECRETS: Record<string, string> = {
  acme: "acme-signing-secret",
  globex: "globex-signing-secret",
};
const tenants = Layer.succeed(Tenants, {
  secretOf: (tenant) =>
    tenant === "broken"
      ? Effect.fail(new Error(`db down, secret was ${SECRETS.acme}`))
      : Effect.succeed(SECRETS[tenant]),
});

const Payload = Schema.Struct({ id: Schema.String });
const body = JSON.stringify({ id: "evt_1" });
const sign = (secret: string, text = body) =>
  `sha256=${createHmac("sha256", secret).update(text).digest("hex")}`;

/** Stops the console, so a test can read what the app logged. */
function quiet() {
  const spies = [
    spyOn(console, "log"),
    spyOn(console, "info"),
    spyOn(console, "warn"),
    spyOn(console, "error"),
    spyOn(console, "debug"),
  ].map((spy) => spy.mockImplementation(() => {}));
  return {
    printed: () => JSON.stringify(spies.flatMap((spy) => spy.mock.calls)),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

/** A webhook at `/hooks/:tenant` whose secret is the tenant's, read from a service. */
function tenantApp(
  options: { telemetry?: boolean; lookups?: string[]; prefix?: string } = {},
) {
  const seen: { rawBody: string }[] = [];
  const hooks = Brick.Service("hooks");
  hooks.webhook({
    name: "push",
    absolutePath: "/hooks/:tenant",
    verify: Brick.hmacSignature({
      secret: function* ({ params }) {
        options.lookups?.push(params.tenant!);
        const found = yield* (yield* Tenants).secretOf(params.tenant!);
        return found === undefined ? undefined : Redacted.make(found);
      },
      header: "x-signature",
      prefix: "sha256=",
    }),
    replay: false,
    input: Payload,
    execute: ({ rawBody }) =>
      Effect.sync(() => {
        seen.push({ rawBody: new TextDecoder().decode(rawBody) });
        return { ok: true as const };
      }),
  });
  const app = track(
    Brick.App({
      services: [hooks],
      layer: tenants,
      requestLogging: false,
      ...(options.telemetry && { telemetry: true }),
      ...(options.prefix && { prefix: options.prefix }),
    }),
  );
  const call = (tenant: string, signature: string | undefined, text = body) =>
    app.handle(
      new Request(`http://localhost/hooks/${tenant}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(signature && { "x-signature": signature }),
        },
        body: text,
      }),
    );
  return { app, call, seen };
}

/** A response as the client sees it, without what differs per request. */
async function shaped(response: Response) {
  const json = (await response.json()) as Record<string, unknown>;
  return {
    status: response.status,
    json: { ...json, requestId: undefined, traceId: undefined },
  };
}

describe("a secret looked up for each delivery", () => {
  it("verifies a delivery with its tenant's secret and refuses another tenant's", async () => {
    const { call, seen } = tenantApp();
    expect((await call("acme", sign(SECRETS.acme!))).status).toBe(200);
    expect((await call("globex", sign(SECRETS.globex!))).status).toBe(200);
    expect(seen).toHaveLength(2);
    expect((await call("globex", sign(SECRETS.acme!))).status).toBe(401);
    expect((await call("acme", sign(SECRETS.globex!))).status).toBe(401);
    expect(seen).toHaveLength(2);
  });

  it("gets the path parameters decoded, as `params`", async () => {
    const { call, seen } = tenantApp();
    // %61cme is "acme"
    expect((await call("%61cme", sign(SECRETS.acme!))).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("answers an unknown tenant, and a null, with the 401 a bad signature gets", async () => {
    const { call } = tenantApp();
    const bad = await shaped(await call("acme", sign("not-the-secret")));
    expect(bad.status).toBe(401);
    expect(await shaped(await call("nobody", sign(SECRETS.acme!)))).toEqual(
      bad,
    );
    const hooks = Brick.Service("nullable");
    hooks.webhook({
      name: "push",
      verify: Brick.hmacSignature({
        // A nullable column gives null although the type says undefined.
        secret: () => Effect.succeed(null as unknown as undefined),
        header: "x-signature",
      }),
      replay: false,
      input: Payload,
      execute: () => Effect.void,
    });
    const app = track(Brick.App({ services: [hooks], requestLogging: false }));
    const response = await app.handle(
      new Request("http://localhost/api/nullable/push", {
        method: "POST",
        headers: { "x-signature": "x" },
        body,
      }),
    );
    expect(await shaped(response)).toEqual(bad);
  });

  it("answers a failed lookup and a defect 503, so the provider retries, and leaks no secret", async () => {
    const logs = quiet();
    try {
      const { call } = tenantApp();
      const failed = await shaped(await call("broken", sign(SECRETS.acme!)));
      expect(failed.status).toBe(503);
      expect(failed.json).toMatchObject({
        code: "SERVICE_UNAVAILABLE",
        status: 503,
      });

      const throws = Brick.Service("throws");
      throws.webhook({
        name: "push",
        absolutePath: "/hooks/throws",
        verify: Brick.hmacSignature({
          secret: () => Effect.die(new Error(`lost ${SECRETS.acme}`)),
          header: "x-signature",
          prefix: "sha256=",
        }),
        replay: false,
        input: Payload,
        execute: () => Effect.void,
      });
      const other = track(
        Brick.App({ services: [throws], requestLogging: false }),
      );
      const died = await other.handle(
        new Request("http://localhost/hooks/throws", {
          method: "POST",
          headers: { "x-signature": sign(SECRETS.acme!) },
          body,
        }),
      );
      expect(await shaped(died)).toEqual(failed);

      const printed = logs.printed();
      // The log names the error's class, so a failure is found, and nothing else.
      expect(printed).toContain("secret lookup failed");
      expect(printed).toContain('"error":"Error"');
      for (const secret of Object.values(SECRETS))
        expect(printed).not.toContain(secret);
      expect(printed).not.toContain("db down");
      expect(JSON.stringify(failed)).not.toContain("db down");
    } finally {
      logs.restore();
    }
  });

  it("records only the error's class in the trace, and a distinct outcome for each refusal", async () => {
    const logs = quiet();
    try {
      const { call } = tenantApp({ telemetry: true });
      const outcomeOf = (name: string) =>
        Brick.spanStore
          .spans()
          .find(
            (span) => span.attributes["brick.webhook.outcome"] !== undefined,
          )?.attributes["brick.webhook.outcome"] ?? name;
      expect((await call("broken", sign(SECRETS.acme!))).status).toBe(503);
      expect(outcomeOf("none")).toBe("lookup_failed");
      const spans = Brick.spanStore.spans();
      const lookup = spans.find((span) => span.name === "webhook.secret");
      expect(lookup).toBeDefined();
      expect(lookup!.status).toBe("error");
      const recorded = JSON.stringify(spans);
      expect(recorded).toContain("SecretLookupFailed");
      expect(recorded).not.toContain("db down");
      for (const secret of Object.values(SECRETS))
        expect(recorded).not.toContain(secret);

      Brick.spanStore.clear();
      expect((await call("nobody", sign(SECRETS.acme!))).status).toBe(401);
      expect(outcomeOf("none")).toBe("refused");
      Brick.spanStore.clear();
      expect((await call("acme", sign("wrong"))).status).toBe(401);
      expect(outcomeOf("none")).toBe("refused");
    } finally {
      logs.restore();
    }
  });

  it("does not look up a secret for a delivery the cheap checks refuse", async () => {
    const lookups: string[] = [];
    const { call } = tenantApp({ lookups });
    // No signature header, and one without its prefix.
    expect((await call("acme", undefined)).status).toBe(401);
    expect((await call("acme", "deadbeef")).status).toBe(401);
    expect(lookups).toEqual([]);
    expect((await call("acme", sign(SECRETS.acme!))).status).toBe(200);
    expect(lookups).toEqual(["acme"]);

    const stripeLookups: string[] = [];
    const hooks = Brick.Service("cheap");
    hooks.webhook({
      name: "stripe",
      verify: Brick.stripeSignature({
        secret: () =>
          Effect.sync(() => {
            stripeLookups.push("stripe");
            return "whsec_x";
          }),
      }),
      eventId: ({ input }) => Effect.succeed(input.id),
      replay: false,
      input: Payload,
      execute: () => Effect.void,
    });
    const app = track(Brick.App({ services: [hooks], requestLogging: false }));
    const send = (t: number, header: string | undefined = `t=${t},v1=ab`) =>
      app.handle(
        new Request("http://localhost/api/cheap/stripe", {
          method: "POST",
          headers: header ? { "stripe-signature": header } : {},
          body,
        }),
      );
    const stale = Math.floor(Date.now() / 1000) - 3600;
    expect((await send(stale)).status).toBe(401);
    expect((await send(0, "")).status).toBe(401);
    expect(stripeLookups).toEqual([]);
  });

  it("takes an Effect, a list, a Redacted and a string back", async () => {
    for (const found of [
      Effect.succeed("lookup-secret"),
      Effect.succeed(Redacted.make("lookup-secret")),
      Effect.succeed(["old-secret", Redacted.make("lookup-secret")]),
    ]) {
      const hooks = Brick.Service("lookups");
      hooks.webhook({
        name: "push",
        verify: Brick.hmacSignature({
          secret: () => found,
          header: "x-signature",
          prefix: "sha256=",
        }),
        replay: false,
        input: Payload,
        execute: () => Effect.void,
      });
      const app = track(
        Brick.App({ services: [hooks], requestLogging: false }),
      );
      const send = (secret: string) =>
        app.handle(
          new Request("http://localhost/api/lookups/push", {
            method: "POST",
            headers: { "x-signature": sign(secret) },
            body,
          }),
        );
      expect((await send("lookup-secret")).status).toBe(200);
      expect((await send("other")).status).toBe(401);
    }
  });

  it("works for stripeSignature, standardWebhooks and twilioSignature", async () => {
    const hooks = Brick.Service("others");
    const lookup = (secret: string) => () => Effect.succeed(secret);
    hooks.webhook({
      name: "stripe",
      verify: Brick.stripeSignature({ secret: lookup("whsec_x") }),
      eventId: ({ input }) => Effect.succeed(input.id),
      replay: false,
      input: Payload,
      execute: () => Effect.void,
    });
    const key = Buffer.from("standard-key").toString("base64");
    hooks.webhook({
      name: "standard",
      verify: Brick.standardWebhooks({ secret: lookup(`whsec_${key}`) }),
      replay: false,
      input: Payload,
      execute: () => Effect.void,
    });
    const url = "https://example.com/api/others/twilio";
    hooks.webhook({
      name: "twilio",
      verify: Brick.twilioSignature({ authToken: lookup("twilio-token"), url }),
      eventId: ({ input }) => Effect.succeed(input.id),
      replay: false,
      input: Payload,
      execute: () => Effect.void,
    });
    const app = track(Brick.App({ services: [hooks], requestLogging: false }));
    const post = (
      name: string,
      headers: Record<string, string>,
      form?: string,
    ) =>
      app.handle(
        new Request(`http://localhost/api/others/${name}`, {
          method: "POST",
          headers: {
            "content-type": form
              ? "application/x-www-form-urlencoded"
              : "application/json",
            ...headers,
          },
          body: form ?? body,
        }),
      );

    const t = Math.floor(Date.now() / 1000);
    const stripe = (secret: string) => ({
      "stripe-signature": `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`,
    });
    expect((await post("stripe", stripe("whsec_x"))).status).toBe(200);
    expect((await post("stripe", stripe("whsec_y"))).status).toBe(401);

    const standard = (secret: string) => ({
      "webhook-id": "msg_1",
      "webhook-timestamp": String(t),
      "webhook-signature": `v1,${createHmac("sha256", Buffer.from(secret)).update(`msg_1.${t}.${body}`).digest("base64")}`,
    });
    expect((await post("standard", standard("standard-key"))).status).toBe(200);
    expect((await post("standard", standard("other-key"))).status).toBe(401);

    // Twilio signs the URL and the form's fields, sorted, as name then value.
    const twilio = (token: string) => ({
      "x-twilio-signature": createHmac("sha1", token)
        .update(`${url}idevt_1`)
        .digest("base64"),
    });
    const form = "id=evt_1";
    expect((await post("twilio", twilio("twilio-token"), form)).status).toBe(
      200,
    );
    expect((await post("twilio", twilio("wrong-token"), form)).status).toBe(
      401,
    );
  });

  it("hashes once for an unknown tenant, as it does for a known one", async () => {
    const hashes: string[] = [];
    const crypto = await import("node:crypto");
    const original = crypto.createHmac;
    const spy = spyOn(crypto, "createHmac").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      hashes.push(String(args[1]));
      return original(...args);
    }) as typeof original);
    try {
      const { call } = tenantApp();
      await call("acme", sign(SECRETS.acme!));
      const known = hashes.length;
      hashes.length = 0;
      await call("nobody", sign(SECRETS.acme!));
      expect(hashes.length).toBe(known);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the services a lookup or a verifier uses", () => {
  const lookupApp = (verify: "lookup" | "verifier") => {
    const hooks = Brick.Service("typed");
    const push =
      verify === "lookup"
        ? hooks.webhook({
            name: "push",
            verify: Brick.hmacSignature({
              secret: function* ({ params }) {
                const found = yield* (yield* Tenants).secretOf(params.t!);
                return found === undefined ? undefined : Redacted.make(found);
              },
              header: "x-signature",
            }),
            replay: false,
            input: Payload,
            execute: () => Effect.void,
          })
        : hooks.webhook({
            name: "push",
            // A generator verifier of your own: its services reach the app's layer too.
            verify: function* ({ params }) {
              const found = yield* (yield* Tenants).secretOf(params.t!);
              return found !== undefined;
            },
            replay: false,
            input: Payload,
            execute: () => Effect.void,
          });
    return { hooks, push };
  };

  for (const kind of ["lookup", "verifier"] as const)
    it(`are required by the app's layer, as an execute's are: a ${kind}`, () => {
      const { hooks, push } = lookupApp(kind);
      expect(() =>
        Brick.App({
          services: [hooks],
          actions: [push],
          layer: tenants,
          requestLogging: false,
        }),
      ).not.toThrow();
      expect(() =>
        Brick.App({
          services: [hooks],
          actions: [push],
          // @ts-expect-error the layer does not provide Tenants
          layer: Layer.empty,
          requestLogging: false,
        }),
      ).not.toThrow();
    });

  it("run for a generator verifier, which gets the path parameters", async () => {
    const hooks = Brick.Service("verifying");
    hooks.webhook({
      name: "push",
      absolutePath: "/verify/:t",
      verify: function* ({ params }) {
        const found = yield* (yield* Tenants).secretOf(params.t!);
        return found !== undefined;
      },
      replay: false,
      input: Payload,
      execute: () => Effect.void,
    });
    const app = track(
      Brick.App({ services: [hooks], layer: tenants, requestLogging: false }),
    );
    const send = (tenant: string) =>
      app.handle(
        new Request(`http://localhost/verify/${tenant}`, {
          method: "POST",
          body,
        }),
      );
    expect((await send("acme")).status).toBe(200);
    expect((await send("nobody")).status).toBe(401);
  });
});

describe("a webhook's raw body", () => {
  it("reaches execute as the bytes that were signed", async () => {
    const { call, seen } = tenantApp();
    const spaced = '{ "id":   "evt_1" }';
    expect(
      (await call("acme", sign(SECRETS.acme!, spaced), spaced)).status,
    ).toBe(200);
    expect(seen).toEqual([{ rawBody: spaced }]);
  });
});

describe("absolutePath", () => {
  const hook = (service: Brick.AnyService, config = {}) =>
    service.webhook({
      name: "stripe",
      verify: Brick.hmacSignature({
        secret: "s",
        header: "x-signature",
        prefix: "sha256=",
      }),
      replay: false,
      input: Payload,
      execute: () => Effect.void,
      ...config,
    } as never);
  const request = (path: string, method = "POST") =>
    new Request(`http://localhost${path}`, {
      method,
      headers: { "x-signature": sign("s") },
      ...(method === "POST" && { body }),
    });

  it("serves the webhook at that path alone, outside the app prefix and the service", async () => {
    const hooks = Brick.Service("billing");
    hook(hooks, { absolutePath: "/webhooks/stripe" });
    const app = track(
      Brick.App({ services: [hooks], requestLogging: false } as never),
    );
    expect((await app.handle(request("/webhooks/stripe"))).status).toBe(200);
    expect((await app.handle(request("/api/billing/stripe"))).status).toBe(404);
    expect(
      (await app.handle(request("/api/billing/webhooks/stripe"))).status,
    ).toBe(404);
    const spec = (await (
      await app.handle(new Request("http://localhost/openapi.json"))
    ).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(spec.paths)).toContain("/webhooks/stripe");
    expect(Object.keys(spec.paths)).not.toContain("/api/billing/stripe");
  });

  it("leaves a webhook with a service-relative path where it was", async () => {
    const hooks = Brick.Service("billing");
    hook(hooks, { path: "/stripe-events" });
    const app = track(
      Brick.App({ services: [hooks], requestLogging: false } as never),
    );
    expect(
      (await app.handle(request("/api/billing/stripe-events"))).status,
    ).toBe(200);
    expect((await app.handle(request("/api/billing/stripe"))).status).toBe(404);
  });

  it("does not take the service's name segment from an action of that name", () => {
    const hooks = Brick.Service("billing");
    hook(hooks, { absolutePath: "/webhooks/stripe" });
    hooks.action({
      name: "Stripe",
      public: true,
      execute: () => Effect.void,
    } as never);
    expect(() =>
      Brick.App({ services: [hooks], requestLogging: false } as never),
    ).not.toThrow();
  });

  it("throws at startup for a path another webhook, an action, an endpoint or a built-in route holds", () => {
    const build = (
      setup: (hooks: Brick.AnyService) => void,
      options: Record<string, unknown> = {},
    ) => {
      const hooks = Brick.Service("billing");
      hook(hooks, { absolutePath: "/webhooks/stripe" });
      setup(hooks);
      return () =>
        Brick.App({
          services: [hooks],
          requestLogging: false,
          ...options,
        } as never);
    };
    expect(
      build((hooks) =>
        hook(hooks, { name: "other", absolutePath: "/webhooks/stripe" }),
      ),
    ).toThrow("a webhook cannot share its route");
    const other = Brick.Service("api");
    other.action({
      name: "x",
      public: true,
      path: "/y",
      execute: () => Effect.void,
    } as never);
    const hooks = Brick.Service("billing");
    hook(hooks, { absolutePath: "/api/api/y" });
    expect(() =>
      Brick.App({ services: [hooks, other], requestLogging: false } as never),
    ).toThrow("a webhook cannot share its route");
    expect(
      build(() => {}, {
        endpoints: [
          {
            method: "POST",
            path: "/webhooks/stripe",
            handler: () => Effect.succeed("ok"),
          },
        ],
      }),
    ).toThrow("a webhook cannot share its route");
  });

  it("throws at startup for Brick's own routes and what is under them, for any method", () => {
    const at = (absolutePath: string, options = {}, method = "POST") => {
      const hooks = Brick.Service("billing");
      hook(hooks, {
        absolutePath,
        method,
        ...(method === "GET" && { verify: () => Effect.succeed(true) }),
      });
      return () =>
        Brick.App({
          services: [hooks],
          requestLogging: false,
          ...options,
        } as never);
    };
    for (const path of [
      "/_health",
      "/_health/x",
      "/openapi.json",
      "/docs",
      "/docs/x",
      "/swagger",
    ])
      for (const method of ["POST", "GET"])
        expect(at(path, {}, method)).toThrow("Brick's own route");
    expect(at("/custom-docs", { docsPath: "/custom-docs" })).toThrow(
      "Brick's own route",
    );
    expect(at("/spec.json", { openApiPath: "/spec.json" })).toThrow(
      "Brick's own route",
    );
    expect(at("/reference", { reference: true })).toThrow("Brick's own route");
    // A route the app does not serve is free, and a name that only starts alike is not under one.
    expect(at("/openapi.json", { openApiPath: "/spec.json" })).not.toThrow();
    expect(at("/docs-hooks")).not.toThrow();
    expect(at("/hooks/docs")).not.toThrow();
  });

  it("throws for a GET webhook on a socket's path", () => {
    const chat = Brick.Service("chat");
    chat.socket({ name: "live", input: {}, output: {}, handlers: {} });
    hook(chat, {
      absolutePath: "/api/chat/live",
      method: "GET",
      verify: () => Effect.succeed(true),
    });
    expect(() =>
      Brick.App({ services: [chat], requestLogging: false } as never),
    ).toThrow("conflicts with a socket");
  });

  it("refuses a path that is not a path, and one given with path", () => {
    const hooks = Brick.Service("billing");
    for (const absolutePath of [
      "webhooks",
      "",
      "/",
      "/a?b=1",
      "/a#b",
      "/a b",
      "/a/*",
      "//a",
      "/a//b",
      "/a/",
      "/:",
      "/a/:/b",
      "/a/:x-y",
      "/a/../b",
      "/a/./b",
      "/a/%2e%2e/b",
      "/_brick",
      "/_brick/services",
      "/_brick/x/:tenant",
    ])
      expect(() => hook(hooks, { absolutePath })).toThrow("absolutePath");
    expect(() => hook(hooks, { absolutePath: "/a", path: "/b" })).toThrow(
      "cannot both be set",
    );
    for (const absolutePath of [
      "/a",
      "/hooks/:tenant",
      "/a.b/c_d/e~f/:id_2",
      "/_bricks",
    ])
      expect(() =>
        hook(Brick.Service(`ok${absolutePath.length}`), { absolutePath }),
      ).not.toThrow();
  });

  it("keeps the app's prefix off an absolutePath and on a default route", async () => {
    const hooks = Brick.Service("billing");
    hook(hooks, { absolutePath: "/webhooks/stripe" });
    hook(hooks, { name: "plain" });
    const app = track(
      Brick.App({
        services: [hooks],
        prefix: "/v2",
        requestLogging: false,
      } as never),
    );
    expect((await app.handle(request("/webhooks/stripe"))).status).toBe(200);
    expect((await app.handle(request("/v2/webhooks/stripe"))).status).toBe(404);
    expect((await app.handle(request("/v2/billing/plain"))).status).toBe(200);
    expect((await app.handle(request("/api/billing/plain"))).status).toBe(404);
  });

  it("describes a path parameter in OpenAPI", async () => {
    const { app } = tenantApp();
    const spec = (await (
      await app.handle(new Request("http://localhost/openapi.json"))
    ).json()) as {
      paths: Record<
        string,
        { post: { parameters: { name: string; in: string }[] } }
      >;
    };
    expect(spec.paths["/hooks/{tenant}"]?.post.parameters).toContainEqual(
      expect.objectContaining({ name: "tenant", in: "path" }),
    );
    expect(Object.keys(spec.paths)).not.toContain("/hooks/:tenant");
  });

  it("keeps an input field in the body when it is named like a path parameter", async () => {
    const hooks = Brick.Service("named");
    hook(hooks, { absolutePath: "/hooks/:id", input: Payload });
    const app = track(Brick.App({ services: [hooks], requestLogging: false }));
    const spec = JSON.stringify(
      await (
        await app.handle(new Request("http://localhost/openapi.json"))
      ).json(),
    );
    expect(spec).toContain('"/hooks/{id}"');
    // The path parameter, and the body field of the same name.
    expect(spec).toContain('"in":"path"');
    expect(spec).toMatch(/"properties":\{"id":/);
  });
});

describe("a failed lookup and a rate limit that rejects, both answering 503", () => {
  it("logs and reports the lookup's 503, and keeps the limit's 503 quiet", async () => {
    const inner = Brick.memory();
    const down = Brick.Storage({
      driver: {
        ...inner,
        increment: () =>
          Promise.reject(
            new Brick.StorageUnavailableError({ message: "down" }),
          ),
      },
    });
    const hooks = Brick.Service("hooks");
    hooks.webhook({
      name: "push",
      absolutePath: "/hooks/:tenant",
      verify: Brick.hmacSignature({
        secret: function* ({ params }) {
          const found = yield* (yield* Tenants).secretOf(params.tenant!);
          return found === undefined ? undefined : Redacted.make(found);
        },
        header: "x-signature",
        prefix: "sha256=",
      }),
      replay: false,
      rateLimit: {
        per: () => "k",
        max: 5,
        windowMs: 60_000,
        whenStorageDown: "reject",
      },
      input: Payload,
      execute: () => Effect.succeed({ ok: true as const }),
    });
    const reported: unknown[] = [];
    const app = track(
      Brick.App({
        services: [hooks],
        layer: tenants,
        storage: down,
        requestLogging: false,
        onError: ({ error }) => Effect.sync(() => void reported.push(error)),
      }),
    );
    const send = (tenant: string) =>
      app.handle(
        new Request(`http://localhost/hooks/${tenant}`, {
          method: "POST",
          headers: { "x-signature": sign(SECRETS.acme!) },
          body,
        }),
      );
    const logs = quiet();
    try {
      // The lookup fails before the limit runs: a real failure, logged and reported.
      const lookup = await send("broken");
      expect(lookup.status).toBe(503);
      expect(lookup.headers.get("retry-after")).toBeNull();
      expect(logs.printed()).toContain("secret lookup failed");
      expect(logs.printed().match(/Server action error/g)).toHaveLength(1);
      expect(reported).toHaveLength(1);

      // The lookup passes, the limit's storage is down and rejects: quiet.
      const limited = await send("acme");
      expect(limited.status).toBe(503);
      expect(limited.headers.get("retry-after")).toBe("1");
      expect(await limited.json()).toMatchObject({
        code: "SERVICE_UNAVAILABLE",
      });
      // Only the once-per-outage notice is new: no second error line, nothing for onError.
      expect(reported).toHaveLength(1);
      expect(logs.printed().match(/Server action error/g)).toHaveLength(1);
      expect(logs.printed()).toContain("Rate limits: storage is unavailable");
    } finally {
      logs.restore();
    }
  });
});
