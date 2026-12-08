import { describe, expect, it, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import {
  type AnyService,
  brick,
  defineService,
  hmacSignature,
  stripeSignature,
  type WebhookRequest,
} from "../src";
import { track } from "./helpers";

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
const tenantOf = (request: WebhookRequest) =>
  new URL(request.url).pathname.split("/").pop()!;

/** A webhook at `/hooks/:tenant` whose secret is the tenant's, read from a service. */
function tenantApp(extra: Record<string, unknown> = {}) {
  const seen: { rawBody: string | undefined }[] = [];
  const hooks = defineService("hooks");
  hooks.webhook({
    name: "push",
    absolutePath: "/hooks/:tenant",
    verify: hmacSignature({
      secret: function* (request) {
        const found = yield* (yield* Tenants).secretOf(tenantOf(request));
        return found === undefined ? undefined : Redacted.make(found);
      },
      header: "x-signature",
      prefix: "sha256=",
    }),
    replay: false,
    input: Payload,
    execute: ({ rawBody }: { rawBody: Uint8Array }) =>
      Effect.sync(() => {
        seen.push({ rawBody: new TextDecoder().decode(rawBody) });
        return { ok: true as const };
      }),
    ...extra,
  } as never);
  const app = track(
    brick({
      services: [hooks],
      layer: tenants,
      requestLogging: false,
    } as never),
  );
  const call = (tenant: string, signature: string, text = body) =>
    app.handle(
      new Request(`http://localhost/hooks/${tenant}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature": signature,
        },
        body: text,
      }),
    );
  return { app, call, seen };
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

  it("answers a missing tenant, a failed lookup and a defect with the 401 a bad signature gets, and leaks no secret", async () => {
    const quiet = [
      spyOn(console, "log"),
      spyOn(console, "info"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
      spyOn(console, "debug"),
    ].map((spy) => spy.mockImplementation(() => {}));
    try {
      const { call } = tenantApp();
      const bad = await call("acme", sign("not-the-secret"));
      const refusals = [
        bad,
        await call("nobody", sign(SECRETS.acme!)),
        await call("broken", sign(SECRETS.acme!)),
      ];
      const texts: string[] = [];
      const shape = async (response: Response) => {
        const text = await response.text();
        texts.push(text);
        const json = JSON.parse(text) as Record<string, unknown>;
        return {
          status: response.status,
          json: { ...json, requestId: undefined, traceId: undefined },
        };
      };
      const expected = await shape(bad);
      expect(expected.status).toBe(401);
      for (const response of refusals.slice(1))
        expect(await shape(response)).toEqual(expected);

      const throws = defineService("throws");
      throws.webhook({
        name: "push",
        absolutePath: "/hooks/throws",
        verify: hmacSignature({
          secret: () => Effect.die(new Error(`lost ${SECRETS.acme}`)),
          header: "x-signature",
          prefix: "sha256=",
        }),
        replay: false,
        input: Payload,
        execute: () => Effect.void,
      });
      const other = track(
        brick({ services: [throws], requestLogging: false } as never),
      );
      const died = await other.handle(
        new Request("http://localhost/hooks/throws", {
          method: "POST",
          headers: { "x-signature": sign(SECRETS.acme!) },
          body,
        }),
      );
      expect(died.status).toBe(401);
      expect(await shape(died)).toEqual(expected);

      const everything = JSON.stringify([
        ...quiet.flatMap((spy) => spy.mock.calls),
        ...texts,
      ]);
      for (const secret of Object.values(SECRETS))
        expect(everything).not.toContain(secret);
    } finally {
      for (const spy of quiet) spy.mockRestore();
    }
  });

  it("takes an Effect, a list, a Redacted and a string back", async () => {
    for (const found of [
      Effect.succeed("lookup-secret"),
      Effect.succeed(Redacted.make("lookup-secret")),
      Effect.succeed(["old-secret", Redacted.make("lookup-secret")]),
    ]) {
      const hooks = defineService("lookups");
      hooks.webhook({
        name: "push",
        verify: hmacSignature({
          secret: () => found,
          header: "x-signature",
          prefix: "sha256=",
        }),
        replay: false,
        input: Payload,
        execute: () => Effect.void,
      });
      const app = track(
        brick({ services: [hooks], requestLogging: false } as never),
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

  it("works for the other verifiers", async () => {
    const hooks = defineService("stripelookup");
    hooks.webhook({
      name: "push",
      verify: stripeSignature({ secret: () => Effect.succeed("whsec_x") }),
      eventId: ({ input }: { input: { id: string } }) =>
        Effect.succeed(input.id),
      replay: false,
      input: Payload,
      execute: () => Effect.void,
    } as never);
    const app = track(
      brick({ services: [hooks], requestLogging: false } as never),
    );
    const timestamp = Math.floor(Date.now() / 1000);
    const send = (secret: string) =>
      app.handle(
        new Request("http://localhost/api/stripelookup/push", {
          method: "POST",
          headers: {
            "stripe-signature": `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`,
          },
          body,
        }),
      );
    expect((await send("whsec_x")).status).toBe(200);
    expect((await send("whsec_y")).status).toBe(401);
  });
});

describe("the services a lookup uses", () => {
  it("are required by the app's layer, as an execute's are", () => {
    const hooks = defineService("typed");
    const push = hooks.webhook({
      name: "push",
      verify: hmacSignature({
        secret: function* (request) {
          const found = yield* (yield* Tenants).secretOf(tenantOf(request));
          return found === undefined ? undefined : Redacted.make(found);
        },
        header: "x-signature",
      }),
      replay: false,
      input: Payload,
      execute: () => Effect.void,
    });
    expect(() =>
      brick({
        services: [hooks],
        actions: [push],
        layer: tenants,
        requestLogging: false,
      }),
    ).not.toThrow();
    expect(() =>
      brick({
        services: [hooks],
        actions: [push],
        // @ts-expect-error the layer does not provide Tenants
        layer: Layer.empty,
        requestLogging: false,
      }),
    ).not.toThrow();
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
  const hook = (service: AnyService, config = {}) =>
    service.webhook({
      name: "stripe",
      verify: hmacSignature({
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
    const hooks = defineService("billing");
    hook(hooks, { absolutePath: "/webhooks/stripe" });
    const app = track(
      brick({ services: [hooks], requestLogging: false } as never),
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
    const hooks = defineService("billing");
    hook(hooks, { path: "/stripe-events" });
    const app = track(
      brick({ services: [hooks], requestLogging: false } as never),
    );
    expect(
      (await app.handle(request("/api/billing/stripe-events"))).status,
    ).toBe(200);
    expect((await app.handle(request("/api/billing/stripe"))).status).toBe(404);
  });

  it("does not take the service's name segment from an action of that name", () => {
    const hooks = defineService("billing");
    hook(hooks, { absolutePath: "/webhooks/stripe" });
    hooks.action({
      name: "Stripe",
      public: true,
      execute: () => Effect.void,
    } as never);
    expect(() =>
      brick({ services: [hooks], requestLogging: false } as never),
    ).not.toThrow();
  });

  it("throws at startup for a path another webhook, an action, an endpoint or a built-in route holds", () => {
    const build = (
      setup: (hooks: AnyService) => void,
      options: Record<string, unknown> = {},
    ) => {
      const hooks = defineService("billing");
      hook(hooks, { absolutePath: "/webhooks/stripe" });
      setup(hooks);
      return () =>
        brick({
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
    const other = defineService("api");
    other.action({
      name: "x",
      public: true,
      path: "/y",
      execute: () => Effect.void,
    } as never);
    const hooks = defineService("billing");
    hook(hooks, { absolutePath: "/api/api/y" });
    expect(() =>
      brick({ services: [hooks, other], requestLogging: false } as never),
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
    const health = defineService("health");
    hook(health, {
      absolutePath: "/_health",
      method: "GET",
      verify: () => Effect.succeed(true),
    });
    expect(() =>
      brick({ services: [health], requestLogging: false } as never),
    ).toThrow("a webhook cannot share its route");
  });

  it("refuses a path that is not a path, and one given with path", () => {
    const hooks = defineService("billing");
    for (const absolutePath of ["webhooks", "/a?b=1", "/a#b", "/a b", "/a/*"])
      expect(() => hook(hooks, { absolutePath })).toThrow(
        "absolutePath must be",
      );
    expect(() => hook(hooks, { absolutePath: "/a", path: "/b" })).toThrow(
      "cannot both be set",
    );
  });
});
