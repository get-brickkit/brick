import {
  afterEach,
  describe,
  expect,
  it,
  setSystemTime,
  spyOn,
} from "bun:test";
import { createHash, createHmac } from "node:crypto";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  Redacted,
  Schema,
} from "effect";
import * as Brick from "../src";
import { track } from "./helpers";

afterEach(() => setSystemTime());

const SECRET = "whsec-test-secret";
const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const github = Brick.hmacSignature({
  secret: SECRET,
  header: "x-hub-signature-256",
  prefix: "sha256=",
});
const delivery = ({ headers }: { headers: Headers }) =>
  Effect.succeed(headers.get("x-delivery") ?? undefined);

const memoryStorage = () => Brick.Storage({ driver: Brick.memory() });

function serve(
  service: Brick.AnyService,
  options: { storage?: Brick.KeyValueStorage } = {},
) {
  return track(
    Brick.App({
      services: [service],
      storage: options.storage ?? memoryStorage(),
      requestLogging: false,
    }),
  );
}

const post = (
  app: ReturnType<typeof serve>,
  body: string,
  headers: Record<string, string> = {},
  path = "/api/integrations/github",
  init: RequestInit = {},
) =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
      ...init,
    }),
  );

const signed =
  (id?: string, extra: Record<string, string> = {}) =>
  (body: string) => ({
    "x-hub-signature-256": sign(body),
    ...(id && { "x-delivery": id }),
    ...extra,
  });

const Action = Schema.Struct({ action: Schema.String });
class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}

function integrations(
  config: Record<string, unknown> = {},
  service: Brick.AnyService = Brick.Service("integrations"),
) {
  const calls: { input: unknown; eventId: string | undefined }[] = [];
  const webhook = service.webhook({
    name: "github",
    verify: github,
    eventId: delivery,
    input: Action,
    execute: ({
      input,
      eventId,
    }: {
      input: unknown;
      eventId: string | undefined;
    }) =>
      Effect.sync(() => {
        calls.push({ input, eventId });
      }),
    ...config,
  } as never);
  return { service, webhook, calls };
}

class Gone extends Schema.TaggedError<Gone>()(
  "Gone",
  { message: Schema.String, details: Schema.optional(Schema.Unknown) },
  { httpApiStatus: 410 },
) {}

const body = JSON.stringify({ action: "a" });
const send = (
  app: ReturnType<typeof serve>,
  id: string,
  extra: Record<string, string> = {},
) => post(app, body, signed(id, extra)(body));

describe("failures", () => {
  it("answers a declared error a delivery throws or fails with by its code and status, and any other as a 500", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const run of [Effect.fail, Effect.die]) {
        const { service } = integrations({
          execute: () => run(new Gone({ message: "Gone", details: { a: 1 } })),
        });
        const response = await send(serve(service), "1");
        expect(response.status).toBe(410);
        expect(await response.json()).toMatchObject({
          name: "ActionExecutionError",
          code: "GONE",
          message: "Gone",
          status: 410,
          details: { a: 1 },
        });
      }
      const { service } = integrations({
        execute: () =>
          Effect.die(Object.assign(new Error("secret"), { status: 410 })),
      });
      const response = await send(serve(service), "2");
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("secret");
    } finally {
      log.mockRestore();
    }
  });
});

describe("hmacSignature", () => {
  it("refuses an unsigned and a wrongly signed delivery, and accepts a signed one", async () => {
    const { service, calls } = integrations();
    const app = serve(service);
    const json = JSON.stringify({ action: "opened" });
    expect((await post(app, json, { "x-delivery": "1" })).status).toBe(401);
    expect(
      (
        await post(app, json, {
          "x-delivery": "2",
          "x-hub-signature-256": sign(json, "other"),
        })
      ).status,
    ).toBe(401);
    expect(
      (await post(app, json, { "x-delivery": "3", "x-hub-signature-256": "x" }))
        .status,
    ).toBe(401);
    expect(calls).toHaveLength(0);
    const ok = await post(app, json, signed("4")(json));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(calls).toEqual([{ input: { action: "opened" }, eventId: "4" }]);
    const refused = await (await post(app, json, { "x-delivery": "5" })).json();
    expect(refused).toMatchObject({
      code: "UNAUTHORIZED",
      status: 401,
      message: "Webhook verification failed",
    });
  });

  it("takes a base64 signature, another algorithm and an unprefixed header", async () => {
    const { service, calls } = integrations({
      verify: Brick.hmacSignature({
        secret: SECRET,
        header: "x-signature",
        algorithm: "sha512",
        encoding: "base64",
      }),
    });
    const app = serve(service);
    const signature = createHmac("sha512", SECRET)
      .update(body)
      .digest("base64");
    expect(
      (await post(app, body, { "x-delivery": "1", "x-signature": signature }))
        .status,
    ).toBe(200);
    expect(
      (
        await post(app, body, {
          "x-delivery": "2",
          "x-signature": signature.toUpperCase(),
        })
      ).status,
    ).toBe(401);
    expect(calls).toHaveLength(1);
  });

  it("accepts a rotated secret: any secret of the list, from strings or Redacted", async () => {
    const { service } = integrations({
      verify: Brick.hmacSignature({
        secret: ["old-secret", Redacted.make("new-secret")],
        header: "x-signature",
      }),
    });
    const app = serve(service);
    const as = (secret: string) =>
      createHmac("sha256", secret).update(body).digest("hex");
    for (const [index, secret] of ["old-secret", "new-secret"].entries())
      expect(
        (
          await post(app, body, {
            "x-delivery": String(index),
            "x-signature": as(secret),
          })
        ).status,
      ).toBe(200);
    expect(
      (
        await post(app, body, {
          "x-delivery": "x",
          "x-signature": as("third-secret"),
        })
      ).status,
    ).toBe(401);
  });

  it("reads a Config from the app's provider, and answers 500 and names it when it is missing", async () => {
    const { service } = integrations({
      verify: Brick.hmacSignature({
        secret: [Config.Redacted("WEBHOOK_TEST_SECRET"), "old-secret"],
        header: "x-signature",
      }),
    });
    const as = (secret: string) =>
      createHmac("sha256", secret).update(body).digest("hex");
    const status = async (app: Brick.App, id: string, secret: string) =>
      (await post(app, body, { "x-delivery": id, "x-signature": as(secret) }))
        .status;
    const options = {
      services: [service],
      storage: Brick.Storage({ driver: Brick.memory() }),
      requestLogging: false,
    };
    const app = track(
      Brick.App({
        ...options,
        layer: ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({ WEBHOOK_TEST_SECRET: "first" }),
        ),
      }),
    );
    await app.start();
    expect(await status(app, "1", "first")).toBe(200);
    expect(await status(app, "2", "old-secret")).toBe(200);
    expect(await status(app, "3", "other")).toBe(401);
    const log = spyOn(console, "error").mockImplementation(() => {});
    const unset = track(Brick.App(options));
    // Not started, as in a test: a delivery is the first to miss it.
    expect(await status(unset, "4", "first")).toBe(500);
    expect(log.mock.calls.flat().map(String).join(" ")).toContain(
      "Missing required config: WEBHOOK_TEST_SECRET",
    );
    log.mockRestore();
    await expect(unset.start()).rejects.toThrow(
      "Missing required config: WEBHOOK_TEST_SECRET.",
    );
  });

  it("refuses everything when the secret is empty, never accepting an empty key", async () => {
    for (const secret of ["", "   ", []]) {
      const { service, calls } = integrations({
        verify: Brick.hmacSignature({ secret, header: "x-signature" }),
      });
      const app = serve(service);
      const log = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(
          (
            await post(app, body, {
              "x-delivery": "1",
              "x-signature": createHmac("sha256", "")
                .update(body)
                .digest("hex"),
            })
          ).status,
        ).toBe(401);
      } finally {
        log.mockRestore();
      }
      expect(calls).toHaveLength(0);
    }
  });

  it("accepts a hex signature written in upper case", async () => {
    const { service } = integrations();
    const app = serve(service);
    const headers = {
      "x-delivery": "1",
      "x-hub-signature-256": `sha256=${sign(body).slice(7).toUpperCase()}`,
    };
    expect((await post(app, body, headers)).status).toBe(200);
  });

  it("refuses a request that is not a POST, which has no body to sign", async () => {
    const verify = Brick.hmacSignature({
      secret: SECRET,
      header: "x-signature",
    });
    const request = {
      rawBody: new Uint8Array(),
      headers: new Headers({
        "x-signature": createHmac("sha256", SECRET).update("").digest("hex"),
      }),
      url: "http://x",
      params: {},
    };
    expect(
      await Effect.runPromise(verify({ ...request, method: "POST" })),
    ).toBe(true);
    expect(await Effect.runPromise(verify({ ...request, method: "GET" }))).toBe(
      false,
    );
  });
});

describe("stripeSignature", () => {
  const STRIPE_SECRET = "whsec_stripe_test";
  const T = 1798765432;
  const BODY = '{"id":"evt_1","type":"checkout.session.completed"}';
  const v1 = (body = BODY, t = T, secret = STRIPE_SECRET) =>
    createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  function billing(options: { toleranceMs?: number; secret?: string[] } = {}) {
    const calls: unknown[] = [];
    const service = Brick.Service("billing");
    service.webhook({
      name: "stripe",
      verify: Brick.stripeSignature({
        secret: options.secret ?? STRIPE_SECRET,
        ...(options.toleranceMs !== undefined && {
          toleranceMs: options.toleranceMs,
        }),
      }),
      input: Schema.Struct({ id: Schema.String, type: Schema.String }),
      eventId: ({ input }) => Effect.succeed(input.id),
      execute: ({ input }) =>
        Effect.sync(() => {
          calls.push(input.id);
        }),
    });
    return { app: serve(service), calls };
  }
  const deliver = (
    app: ReturnType<typeof serve>,
    signature: string,
    body = BODY,
  ) =>
    post(app, body, { "stripe-signature": signature }, "/api/billing/stripe");

  it("accepts a signed event and runs a replayed delivery once", async () => {
    setSystemTime(new Date(T * 1000));
    const { app, calls } = billing();
    const header = `t=${T},v1=${v1()},v0=${"0".repeat(64)}`;
    expect((await deliver(app, header)).status).toBe(200);
    expect(await (await deliver(app, header)).json()).toEqual({
      duplicate: true,
    });
    expect(calls).toEqual(["evt_1"]);
  });

  it("refuses a missing, wrong, altered or v0-only signature", async () => {
    setSystemTime(new Date(T * 1000));
    const { app, calls } = billing();
    for (const header of [
      "",
      `t=${T}`,
      `v1=${v1()}`,
      `t=${T},v1=deadbeef`,
      `t=${T},v1=${v1(BODY, T, "whsec_other")}`,
      `t=${T + 1},v1=${v1()}`,
      `t=${T},v0=${v1()}`,
      `t=${T}.5,v1=${v1(BODY, `${T}.5` as never)}`,
    ])
      expect((await deliver(app, header)).status).toBe(401);
    // The signature of another body.
    expect(
      (await deliver(app, `t=${T},v1=${v1()}`, '{"id":"evt_2","type":"x"}'))
        .status,
    ).toBe(401);
    expect(calls).toEqual([]);
  });

  it("takes any one of several v1 signatures and secrets, as in a rotation", async () => {
    setSystemTime(new Date(T * 1000));
    const { app } = billing();
    expect(
      (await deliver(app, `t=${T},v1=${"a".repeat(64)},v1=${v1()}`)).status,
    ).toBe(200);
    const rotated = billing({ secret: ["whsec_new", STRIPE_SECRET] });
    expect((await deliver(rotated.app, `t=${T},v1=${v1()}`)).status).toBe(200);
  });

  it("refuses an expired or future timestamp, with the tolerance from toleranceMs", async () => {
    const header = `t=${T},v1=${v1()}`;
    const { app } = billing();
    setSystemTime(new Date((T + 301) * 1000));
    expect((await deliver(app, header)).status).toBe(401);
    setSystemTime(new Date((T - 301) * 1000));
    expect((await deliver(app, header)).status).toBe(401);
    const wide = billing({ toleranceMs: 600_000 });
    setSystemTime(new Date((T + 301) * 1000));
    expect((await deliver(wide.app, header)).status).toBe(200);
  });

  it("refuses a toleranceMs that would turn the timestamp check off", () => {
    for (const toleranceMs of [NaN, Infinity, 0, -1])
      expect(() =>
        Brick.stripeSignature({ secret: "whsec_x", toleranceMs }),
      ).toThrow("toleranceMs must be a finite number above 0");
  });
});

describe("standardWebhooks", () => {
  const DOCS_SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
  const TIMESTAMP = "1614265330";
  const BODY = '{"test": 2432232314}';
  const SIGNATURE = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";
  const headers = (extra: Record<string, string> = {}) => ({
    "webhook-id": ID,
    "webhook-timestamp": TIMESTAMP,
    "webhook-signature": SIGNATURE,
    ...extra,
  });
  function payments(options: { toleranceMs?: number } = {}) {
    const calls: unknown[] = [];
    const service = Brick.Service("billing");
    service.webhook({
      name: "payments",
      verify: Brick.standardWebhooks({ secret: DOCS_SECRET, ...options }),
      input: Schema.Struct({ test: Schema.Number }),
      execute: ({ input, eventId }) =>
        Effect.sync(() => {
          calls.push({ input, eventId });
        }),
    });
    return { app: serve(service), calls };
  }
  const deliver = (
    app: ReturnType<typeof serve>,
    extra: Record<string, string> = {},
    payload = BODY,
  ) => post(app, payload, headers(extra), "/api/billing/payments");

  it("accepts the published example and uses the webhook-id as the event id", async () => {
    setSystemTime(new Date(Number(TIMESTAMP) * 1000));
    const { app, calls } = payments();
    expect((await deliver(app)).status).toBe(200);
    expect(calls).toEqual([{ input: { test: 2432232314 }, eventId: ID }]);
    expect(await (await deliver(app)).json()).toEqual({ duplicate: true });
    expect(calls).toHaveLength(1);
  });

  it("reads Svix's svix-* headers the same way", async () => {
    setSystemTime(new Date(Number(TIMESTAMP) * 1000));
    const { app, calls } = payments();
    const response = await post(
      app,
      BODY,
      {
        "svix-id": ID,
        "svix-timestamp": TIMESTAMP,
        "svix-signature": SIGNATURE,
      },
      "/api/billing/payments",
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("refuses a missing, wrong, altered and unsupported signature", async () => {
    setSystemTime(new Date(Number(TIMESTAMP) * 1000));
    const { app, calls } = payments();
    const tampered: Record<string, string>[] = [
      { "webhook-signature": "" },
      { "webhook-signature": "v1,AAAA" },
      { "webhook-signature": SIGNATURE.replace("v1", "v1a") },
      { "webhook-id": "msg_other" },
      { "webhook-timestamp": "1614265331" },
    ];
    for (const extra of tampered)
      expect((await deliver(app, extra)).status).toBe(401);
    expect((await deliver(app, {}, '{"test": 1}')).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("takes any one of several signatures, as in a secret rotation", async () => {
    setSystemTime(new Date(Number(TIMESTAMP) * 1000));
    const { app } = payments();
    const response = await deliver(app, {
      "webhook-signature": `v1,wrong ${SIGNATURE}`,
    });
    expect(response.status).toBe(200);
  });

  it("refuses a timestamp outside the tolerance, either way, and takes the tolerance from toleranceMs", async () => {
    const { app } = payments();
    setSystemTime(new Date((Number(TIMESTAMP) + 301) * 1000));
    expect((await deliver(app)).status).toBe(401);
    setSystemTime(new Date((Number(TIMESTAMP) - 301) * 1000));
    expect((await deliver(app, { "webhook-id": "x" })).status).toBe(401);
    const wide = payments({ toleranceMs: 600_000 });
    setSystemTime(new Date((Number(TIMESTAMP) + 301) * 1000));
    expect((await deliver(wide.app)).status).toBe(200);
  });

  it("refuses a toleranceMs that would turn the timestamp check off", () => {
    for (const toleranceMs of [NaN, Infinity, 0, -1])
      expect(() =>
        Brick.standardWebhooks({ secret: DOCS_SECRET, toleranceMs }),
      ).toThrow("toleranceMs must be a finite number above 0");
  });

  it("refuses a secret that is no key", async () => {
    setSystemTime(new Date(Number(TIMESTAMP) * 1000));
    const service = Brick.Service("billing");
    service.webhook({
      name: "payments",
      verify: Brick.standardWebhooks({ secret: "not base64 !" }),
      input: Schema.Struct({ test: Schema.Number }),
      execute: () => Effect.void,
    });
    const log = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await deliver(serve(service))).status).toBe(401);
    } finally {
      log.mockRestore();
    }
  });
});

describe("twilioSignature", () => {
  const TOKEN = "12345";
  const URL_SIGNED = "https://example.com/myapp.php?foo=1&bar=2";
  const FORM =
    "CallSid=CA1234567890ABCDE&Caller=%2B14158675310&Digits=1234&From=%2B14158675310&To=%2B18005551212";
  const SIGNATURE = "L/OH5YylLD5NRKLltdqwSvS0BnU=";
  function telephony(
    url:
      | string
      | ((request: { url: string }) => Effect.Effect<string>) = URL_SIGNED,
  ) {
    const calls: unknown[] = [];
    const service = Brick.Service("telephony");
    service.webhook({
      name: "voiceStatus",
      verify: Brick.twilioSignature({ authToken: TOKEN, url: url as never }),
      eventId: ({ input }) =>
        Effect.succeed(`${input.CallSid}:${input.Digits}`),
      input: Schema.Struct({
        CallSid: Schema.String,
        Digits: Schema.Number,
        Ignored: Schema.optionalKey(Schema.String),
      }),
      execute: ({ input }) =>
        Effect.sync(() => {
          calls.push(input);
          return new Response("<Response/>", {
            headers: { "content-type": "text/xml" },
          });
        }),
    });
    return { app: serve(service), calls };
  }
  const deliver = (
    app: ReturnType<typeof serve>,
    signature: string | undefined,
    payload = FORM,
    type = "application/x-www-form-urlencoded",
  ) =>
    post(
      app,
      payload,
      {
        "content-type": type,
        ...(signature ? { "x-twilio-signature": signature } : {}),
      },
      "/api/telephony/voice-status",
    );

  it("accepts the documented example, parses the form, and answers with the handler's Response", async () => {
    const { app, calls } = telephony();
    const response = await deliver(app, SIGNATURE);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/xml");
    expect(await response.text()).toBe("<Response/>");
    expect(calls).toEqual([{ CallSid: "CA1234567890ABCDE", Digits: 1234 }]);
  });

  it("refuses an unsigned, wrongly signed, tampered or re-addressed delivery", async () => {
    const { app, calls } = telephony();
    expect((await deliver(app, undefined)).status).toBe(401);
    expect((await deliver(app, "AAAA/OH5YylLD5NRKLltdqwSvS0BnU=")).status).toBe(
      401,
    );
    expect(
      (await deliver(app, SIGNATURE, FORM.replace("1234", "1235"))).status,
    ).toBe(401);
    expect((await deliver(app, SIGNATURE, `${FORM}&Extra=1`)).status).toBe(401);
    expect(
      (
        await deliver(
          telephony("https://other.example/myapp.php?foo=1&bar=2").app,
          SIGNATURE,
        )
      ).status,
    ).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("takes the public URL from the app, per request", async () => {
    const seen: string[] = [];
    const { app } = telephony((request) => {
      seen.push(request.url);
      return Effect.succeed(URL_SIGNED);
    });
    expect((await deliver(app, SIGNATURE)).status).toBe(200);
    expect(seen[0]).toContain("/api/telephony/voice-status");
  });

  it("signs a JSON body through its bodySHA256 query parameter", async () => {
    const json = JSON.stringify({ CallSid: "CA1", Digits: 7 });
    const hash = createHash("sha256").update(json).digest("hex");
    const url = `https://example.com/hook?bodySHA256=${hash}`;
    const signature = createHmac("sha1", TOKEN).update(url).digest("base64");
    const { app, calls } = telephony(url);
    expect(
      (await deliver(app, signature, json, "application/json")).status,
    ).toBe(200);
    expect(calls).toEqual([{ CallSid: "CA1", Digits: 7 }]);
    expect(
      (
        await deliver(
          app,
          signature,
          json.replace("7", "8"),
          "application/json",
        )
      ).status,
    ).toBe(401);
  });

  it("checks the body against bodySHA256 whatever content-type the delivery claims", async () => {
    const json = JSON.stringify({ CallSid: "CA1", Digits: 7 });
    const hash = createHash("sha256").update(json).digest("hex");
    const url = `https://example.com/hook?bodySHA256=${hash}`;
    const signature = createHmac("sha1", TOKEN).update(url).digest("base64");
    const verify = Brick.twilioSignature({ authToken: TOKEN, url });
    const check = (contentType: string | undefined, rawBody: string) =>
      Effect.runPromise(
        verify({
          rawBody: new TextEncoder().encode(rawBody),
          headers: new Headers({
            "x-twilio-signature": signature,
            ...(contentType ? { "content-type": contentType } : {}),
          }),
          url,
          method: "POST",
          params: {},
        }),
      );
    expect(await check("application/json", json)).toBe(true);
    expect(await check(undefined, "")).toBe(false);
    expect(await check("text/plain", json.replace("7", "8"))).toBe(false);
  });
});

describe("a webhook with a rate limit that rejects", () => {
  it("keeps both 503 texts in OpenAPI", () => {
    const { service } = integrations({
      rateLimit: {
        per: "ip",
        max: 1,
        windowMs: 1000,
        whenStorageDown: "reject",
      },
    });
    const { responses } = Brick.generateOpenApiSpec({ services: [service] })
      .paths["/api/integrations/github"].post;
    expect(responses["503"].description).toBe(
      "Webhook storage is unavailable; retry later; Rate limit storage is unavailable; retry later",
    );
    expect(responses["503"].headers["Retry-After"]).toBeDefined();
  });
});

describe("a GET webhook", () => {
  it("cannot take a verifier that signs the body, and says why", () => {
    expect(() =>
      Brick.Service("hooks").webhook({
        name: "ping",
        method: "GET",
        verify: github,
        replay: false,
        input: Action,
        execute: () => Effect.void,
      }),
    ).toThrow('method "GET" has no body, and this verifier signs the body');
  });

  it("is signed by Twilio over its URL, and served from its query string", async () => {
    const url = "https://example.com/api/hooks/ping?action=go";
    const signature = createHmac("sha1", "tok").update(url).digest("base64");
    const calls: unknown[] = [];
    const service = Brick.Service("hooks");
    service.webhook({
      name: "ping",
      method: "GET",
      verify: Brick.twilioSignature({ authToken: "tok", url }),
      replay: false,
      input: Action,
      execute: ({ input }) =>
        Effect.sync(() => {
          calls.push(input);
        }),
    });
    const app = serve(service);
    const call = (query: string, sig = signature) =>
      app.handle(
        new Request(`http://localhost/api/hooks/ping?${query}`, {
          headers: { "x-twilio-signature": sig },
        }),
      );
    expect((await call("action=go")).status).toBe(200);
    expect(calls).toEqual([{ action: "go" }]);
    expect((await call("action=stop")).status).toBe(401);
    expect((await call("action=go", "bad")).status).toBe(401);
  });
});

describe("a webhook's route", () => {
  it("is not taken by an action, or taken from one, whichever is defined first", () => {
    for (const hookFirst of [true, false]) {
      const hooks = Brick.Service("hooks");
      const hook = () =>
        hooks.webhook({
          name: "ping",
          path: "/ping",
          verify: github,
          replay: false,
          input: Action,
          execute: () => Effect.void,
        });
      const act = () =>
        hooks.action({
          name: "other",
          path: "/ping",
          execute: () => Effect.void,
        });
      if (hookFirst) {
        hook();
        act();
      } else {
        act();
        hook();
      }
      expect(() => Brick.App({ services: [hooks] })).toThrow(
        "a webhook cannot share its route",
      );
    }
  });

  it("is not replaced by an action of the same name", () => {
    const hooks = Brick.Service("hooks");
    hooks.webhook({
      name: "ping",
      verify: github,
      replay: false,
      input: Action,
      execute: () => Effect.void,
    });
    expect(() =>
      hooks.action({ name: "ping", execute: () => Effect.void }),
    ).toThrow('duplicate action "ping"');
  });
});

describe("a custom verifier", () => {
  const verifying = (verify: Brick.WebhookVerifier) => {
    const { service, calls } = integrations({ verify, replay: false });
    return { app: serve(service), calls };
  };

  it("is given the raw body, the headers, the URL and the method", async () => {
    const seen: unknown[] = [];
    const { app } = verifying((request) => {
      seen.push({
        body: new TextDecoder().decode(request.rawBody),
        header: request.headers.get("x-test"),
        url: request.url,
        method: request.method,
      });
      return Effect.succeed(true);
    });
    await post(app, body, { "x-test": "v" });
    expect(seen).toEqual([
      {
        body,
        header: "v",
        url: "http://localhost/api/integrations/github",
        method: "POST",
      },
    ]);
  });

  it("accepts on true, and names the event with { eventId }", async () => {
    const { service, calls } = integrations({
      verify: Object.assign(() => Effect.succeed({ eventId: 7 }), {
        suppliesEventId: true as const,
      }),
      eventId: undefined,
    });
    expect((await post(serve(service), body)).status).toBe(200);
    expect(calls[0]!.eventId).toBe("7");
  });

  it("refuses on false, on a failure, on a defect and on anything else", async () => {
    const log = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const verdict of [
        Effect.succeed(false),
        Effect.fail("no"),
        Effect.die(new Error("boom")),
        Effect.succeed("yes" as never),
        Effect.succeed({ eventId: "" }),
        Effect.succeed(undefined as never),
      ]) {
        const { app, calls } = verifying(() => verdict as never);
        expect((await post(app, body)).status).toBe(401);
        expect(calls).toHaveLength(0);
      }
    } finally {
      log.mockRestore();
    }
  });

  it("warns of a verifier that fails: the webhook and the error's class, never its message", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { app } = verifying(() =>
        Effect.die(new TypeError("secret-leaking-message")),
      );
      await post(app, body);
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain("TypeError");
      expect(logged).toContain("github");
      expect(logged).not.toContain("secret-leaking-message");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not log a delivery whose signature is merely wrong: anyone can send those", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { app } = verifying(() => Effect.succeed(false));
      await post(app, body);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("nothing runs before the verifier accepts", () => {
  it("runs no app code and parses nothing for an unverified delivery", async () => {
    const ran: string[] = [];
    const service = Brick.Service("integrations", {
      middleware: [
        Brick.Middleware({
          provides: Actor,
          resolve: () =>
            Effect.sync(() => {
              ran.push("middleware");
              return { id: "u" };
            }),
        }),
      ],
    });
    integrations(
      {
        eventId: () =>
          Effect.sync(() => {
            ran.push("eventId");
            return "1";
          }),
        rateLimit: { per: () => "k", max: 5, windowMs: 1000 },
        execute: () =>
          Effect.sync(() => {
            ran.push("execute");
          }),
      },
      service,
    );
    const app = serve(service);
    expect((await post(app, "not json", { "x-delivery": "1" })).status).toBe(
      401,
    );
    expect(ran).toEqual([]);
  });

  it("runs in order: verify, parse, event id, rate limit, execute, and never the service's middleware", async () => {
    const order: string[] = [];
    const service = Brick.Service("integrations", {
      middleware: [
        Brick.Middleware({
          provides: Actor,
          resolve: () =>
            Effect.sync(() => {
              order.push("middleware");
              return { id: "u" };
            }),
        }),
      ],
    });
    integrations(
      {
        verify: () =>
          Effect.sync(() => {
            order.push("verify");
            return true;
          }),
        eventId: () =>
          Effect.sync(() => {
            order.push("eventId");
            return "1";
          }),
        rateLimit: {
          per: () => {
            order.push("rateLimit");
            return "k";
          },
          max: 5,
          windowMs: 1000,
        },
        execute: () =>
          Effect.sync(() => {
            order.push("execute");
          }),
      },
      service,
    );
    expect((await post(serve(service), body)).status).toBe(200);
    expect(order).toEqual(["verify", "eventId", "rateLimit", "execute"]);
  });
});

describe("the body", () => {
  const limited = (maxBodyBytes: number) =>
    serve(integrations({ maxBodyBytes, replay: false }).service);

  it("answers 413 over maxBodyBytes by Content-Length, before verifying", async () => {
    const verified: string[] = [];
    const { service } = integrations({
      maxBodyBytes: 10,
      replay: false,
      verify: () =>
        Effect.sync(() => {
          verified.push("verify");
          return true;
        }),
    });
    const response = await post(serve(service), "x".repeat(50));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(verified).toEqual([]);
  });

  it("holds the cap for a chunked body that declares no length", async () => {
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 5; i++)
          controller.enqueue(new TextEncoder().encode("x".repeat(10)));
        controller.close();
      },
    });
    const response = await limited(25).handle(
      new Request("http://localhost/api/integrations/github", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(response.status).toBe(413);
  });

  it("defaults the cap to 1 MiB", async () => {
    const { service, calls } = integrations({
      replay: false,
      verify: () => Effect.succeed(true),
    });
    const app = serve(service);
    const over = JSON.stringify({ action: "x".repeat(1024 * 1024) });
    expect((await post(app, over)).status).toBe(413);
    expect((await post(app, body)).status).toBe(200);
    expect(calls).toHaveLength(1);
  });
});

describe("the payload", () => {
  const open = (config: Record<string, unknown> = {}) => {
    const { service, calls } = integrations({
      replay: false,
      verify: () => Effect.succeed(true),
      ...config,
    });
    return { app: serve(service), calls };
  };

  it("answers 400 for a payload the schema refuses, and for one that is not JSON", async () => {
    const { app, calls } = open();
    const invalid = await post(app, JSON.stringify({ action: 1 }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      name: "ValidationError",
      errors: [{ path: "/action" }],
    });
    const broken = await post(app, "{nope");
    expect(broken.status).toBe(400);
    expect((await broken.json()).errors).toEqual([
      { path: "", message: "Body is not valid JSON" },
    ]);
    expect(calls).toHaveLength(0);
  });

  it("drops properties the schema does not declare, nested ones too", async () => {
    const { app, calls } = open({
      input: Schema.Struct({
        action: Schema.String,
        repo: Schema.Struct({ name: Schema.String }),
      }),
    });
    await post(
      app,
      JSON.stringify({
        action: "a",
        extra: 1,
        repo: { name: "n", private: true },
      }),
    );
    expect(calls[0]!.input).toEqual({ action: "a", repo: { name: "n" } });
  });

  it("reads a form body and coerces its values like query values", async () => {
    const { app, calls } = open({
      input: Schema.Struct({
        id: Schema.Number,
        on: Schema.Boolean,
        tags: Schema.Array(Schema.String),
      }),
    });
    const response = await post(app, "id=7&on=true&tags=a&tags=b", {
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(response.status).toBe(200);
    expect(calls[0]!.input).toEqual({ id: 7, on: true, tags: ["a", "b"] });
  });

  it("answers with a Response as it is, and { ok: true } for nothing", async () => {
    const reply = open({
      execute: () => Effect.succeed(new Response("hello", { status: 202 })),
    });
    const response = await post(reply.app, body);
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("hello");
    expect(await (await post(open().app, body)).json()).toEqual({ ok: true });
  });

  it("answers what the handler returns, and maps what it fails with", async () => {
    const value = open({ execute: () => Effect.succeed({ done: 1 }) });
    expect(await (await post(value.app, body)).json()).toEqual({ done: 1 });
    class Teapot extends Schema.TaggedError<Teapot>()(
      "Teapot",
      { message: Schema.String },
      { httpApiStatus: 418 },
    ) {}
    const failing = open({
      errors: [Teapot],
      execute: () => Effect.fail(new Teapot({ message: "I'm a teapot" })),
    });
    const response = await post(failing.app, body);
    expect(response.status).toBe(418);
    expect(await response.json()).toMatchObject({ code: "TEAPOT" });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const crashing = open({
        execute: () => Effect.die(new Error("internal detail")),
      });
      const crashed = await post(crashing.app, body);
      expect(crashed.status).toBe(500);
      expect(JSON.stringify(await crashed.json())).not.toContain(
        "internal detail",
      );
    } finally {
      log.mockRestore();
    }
  });

  it("redacts a Sensitive field of its input in its logs and its error response", async () => {
    const service = Brick.Service("integrations");
    service.webhook({
      name: "github",
      verify: () => Effect.succeed(true),
      replay: false,
      input: Schema.Struct({ token: Brick.Sensitive(Schema.String) }),
      execute: ({ input }) =>
        Effect.gen(function* () {
          yield* Effect.log(`got ${input.token}`);
          return yield* Effect.die(new Error(`failed with ${input.token}`));
        }),
    });
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.join(" "));
      }),
    );
    try {
      const response = await post(
        serve(service),
        JSON.stringify({ token: "tok_live_4f9a8b7c6d5e" }),
      );
      expect(response.status).toBe(500);
      expect(JSON.stringify(await response.json())).not.toContain(
        "tok_live_4f9a8b7c6d5e",
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(lines.join("\n")).not.toContain("tok_live_4f9a8b7c6d5e");
    expect(lines.join("\n")).toContain("got [REDACTED]");
  });
});

describe("a delivery sent twice", () => {
  it("runs the first delivery, and answers a repeat after success with duplicate: true", async () => {
    const { service, calls } = integrations();
    const app = serve(service);
    const first = await send(app, "evt-1");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    expect(await (await send(app, "evt-1")).json()).toEqual({
      duplicate: true,
    });
    expect(calls).toHaveLength(1);
    expect((await send(app, "evt-2")).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("keeps one event id apart per service and per webhook", async () => {
    const first = integrations();
    const other = integrations({ name: "gitlab" }, Brick.Service("mirror"));
    const second = integrations({ name: "other" }, first.service);
    const app = track(
      Brick.App({
        services: [first.service, other.service],
        storage: memoryStorage(),
        requestLogging: false,
      }),
    );
    expect((await send(app, "evt")).status).toBe(200);
    expect(
      (await post(app, body, signed("evt")(body), "/api/integrations/other"))
        .status,
    ).toBe(200);
    expect(
      (await post(app, body, signed("evt")(body), "/api/mirror/gitlab")).status,
    ).toBe(200);
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(other.calls).toHaveLength(1);
  });

  it("answers 409 to a delivery that arrives while another is being handled, and 200 duplicate once it is done", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started: string[] = [];
    const { service } = integrations({
      execute: ({ ctx }: any) =>
        Effect.gen(function* () {
          started.push(ctx.request.headers.get("x-run"));
          yield* Effect.promise(() => gate);
          return { ran: true };
        }),
    });
    const app = serve(service);
    const first = send(app, "evt", { "x-run": "1" });
    await Bun.sleep(50);
    const second = await send(app, "evt", { "x-run": "2" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: "CONFLICT" });
    release();
    expect(await (await first).json()).toEqual({ ran: true });
    expect(await (await send(app, "evt")).json()).toEqual({ duplicate: true });
    expect(started).toEqual(["1"]);
  });

  it("keeps its claim while execute runs past the claim's lifetime", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started: string[] = [];
    const { service } = integrations({
      execute: ({ ctx }: any) =>
        Effect.gen(function* () {
          started.push(ctx.request.headers.get("x-run"));
          yield* Effect.promise(() => gate);
          return { ran: true };
        }),
    });
    const app = serve(service);
    // Make the minutes-long renewal timer fire within milliseconds.
    const realSetTimeout = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => realSetTimeout(fn, ms! >= 60_000 ? 10 : ms)) as any);
    try {
      const first = send(app, "evt", { "x-run": "1" });
      await Bun.sleep(50);
      setSystemTime(new Date(Date.now() + 6 * 60_000));
      await Bun.sleep(50);
      const second = send(app, "evt", { "x-run": "2" });
      await Bun.sleep(50);
      const handledTwice = started.length > 1;
      release();
      await first;
      expect((await second).status).toBe(handledTwice ? 200 : 409);
      expect(handledTwice).toBe(false);
    } finally {
      timers.mockRestore();
    }
  });

  it("releases the claim when execute fails, so the provider's retry runs", async () => {
    let fail = true;
    const { service, calls } = integrations({
      execute: ({ input }: any) =>
        fail
          ? Effect.die(new Error("handler failed"))
          : Effect.sync(() => calls.push({ input, eventId: "x" })),
    });
    const app = serve(service);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await send(app, "evt")).status).toBe(500);
    } finally {
      log.mockRestore();
    }
    fail = false;
    expect((await send(app, "evt")).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("releases the claim when the rate limit refuses, and for a failing Response", async () => {
    const limited = integrations(
      {
        name: "limited",
        rateLimit: { per: () => "k", max: 1, windowMs: 60_000 },
      },
      Brick.Service("integrations"),
    );
    const app2 = serve(limited.service);
    const path = "/api/integrations/limited";
    const hit = (id: string) => post(app2, body, signed(id)(body), path);
    expect((await hit("a")).status).toBe(200);
    expect((await hit("b")).status).toBe(429);
    expect((await hit("b")).status).toBe(429);

    let status = 500;
    const responding = integrations({
      name: "responding",
      execute: () => Effect.succeed(new Response("no", { status })),
    });
    const app3 = serve(responding.service);
    const path3 = "/api/integrations/responding";
    const again = (id: string) => post(app3, body, signed(id)(body), path3);
    expect((await again("evt")).status).toBe(500);
    status = 200;
    expect((await again("evt")).status).toBe(200);
    expect(await (await again("evt")).json()).toEqual({ duplicate: true });
  });

  it("remembers a handled id for replay.ttlMs and then runs it again", async () => {
    const { service, calls } = integrations({ replay: { ttlMs: 80 } });
    const app = serve(service);
    expect((await send(app, "evt")).status).toBe(200);
    expect(await (await send(app, "evt")).json()).toEqual({ duplicate: true });
    await Bun.sleep(120);
    expect((await send(app, "evt")).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("answers 400 to a verified delivery that has no id, without running it", async () => {
    const { service, calls } = integrations();
    const response = await post(serve(service), body, signed()(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "BAD_REQUEST",
      message: "The delivery has no event id",
    });
    expect(calls).toHaveLength(0);
  });

  it('takes 0 as an id, and 7 and "7" as one; anything else is no id', async () => {
    const { service, calls } = integrations({
      eventId: ({ input }: { input: { action: string } }) =>
        Effect.succeed(
          input.action === "zero"
            ? 0
            : input.action === "seven"
              ? 7
              : input.action === "string"
                ? "7"
                : input.action === "float"
                  ? 1.5
                  : input.action === "empty"
                    ? ""
                    : undefined,
        ),
    });
    const app = serve(service);
    const as = (action: string) =>
      post(
        app,
        JSON.stringify({ action }),
        signed()(JSON.stringify({ action })),
      );
    expect((await as("zero")).status).toBe(200);
    expect((await as("seven")).status).toBe(200);
    expect(await (await as("string")).json()).toEqual({ duplicate: true });
    for (const bad of ["float", "empty", "none"])
      expect((await as(bad)).status).toBe(400);
    expect(calls.map((call) => call.eventId)).toEqual(["0", "7"]);
  });

  it("hashes a long event id into the key, and still tells ids apart", async () => {
    const { service, calls } = integrations();
    const app = serve(service);
    const long = (tail: string) => "x".repeat(200) + tail;
    expect((await send(app, long("a"))).status).toBe(200);
    expect((await send(app, long("b"))).status).toBe(200);
    expect(await (await send(app, long("a"))).json()).toEqual({
      duplicate: true,
    });
    expect(calls).toHaveLength(2);
  });
});

describe("when the storage cannot answer", () => {
  function storage(options: {
    putIfAbsent?: Brick.KeyValueDriver["putIfAbsent"];
    put?: Brick.KeyValueDriver["put"];
  }) {
    return Brick.Storage({ driver: { ...Brick.memory(), ...options } });
  }
  const unavailable = () =>
    Promise.reject(new Brick.StorageUnavailableError({ message: "down" }));

  it("answers 503 without running execute, and never calls the delivery handled", async () => {
    const { service, calls } = integrations();
    const app = serve(service, {
      storage: storage({ putIfAbsent: unavailable }),
    });
    const log = spyOn(console, "error").mockImplementation(() => {});
    const response = await send(app, "evt").finally(() => log.mockRestore());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: "Webhook storage is unavailable; retry later",
    });
    expect(calls).toHaveLength(0);
  });

  it("answers the handler's success when the id cannot be recorded, and warns", async () => {
    const { service, calls } = integrations();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const app = serve(service, { storage: storage({ put: unavailable }) });
      expect((await send(app, "evt")).status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(warn.mock.calls.flat().join(" ")).toContain(
        "Webhook handled, but its id was not recorded",
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("replay: false", () => {
  it("runs every delivery, needs no storage and no event id", async () => {
    const calls: unknown[] = [];
    const service = Brick.Service("integrations");
    service.webhook({
      name: "github",
      verify: github,
      replay: false,
      input: Action,
      execute: ({ eventId }) =>
        Effect.sync(() => {
          calls.push(eventId);
        }),
    });
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    for (let i = 0; i < 2; i++)
      expect((await post(app, body, signed()(body))).status).toBe(200);
    expect(await Effect.runPromise(Effect.succeed(calls))).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe("startup errors", () => {
  const define = (config: Record<string, unknown>) => () =>
    Brick.Service("integrations").webhook({
      name: "github",
      verify: github,
      input: Action,
      execute: () => Effect.void,
      ...config,
    } as never);

  it("fails when nothing names the delivery and replay is not switched off", () => {
    expect(define({})).toThrow("has no event id to tell deliveries apart by");
  });

  it("does not fail when the verifier supplies the id, or eventId is given, or replay is false", () => {
    expect(
      define({ verify: Brick.standardWebhooks({ secret: "whsec_AAAA" }) }),
    ).not.toThrow();
    expect(define({ eventId: delivery })).not.toThrow();
    expect(define({ replay: false })).not.toThrow();
  });

  it("fails without a verifier or an input schema, and on options it cannot run with", () => {
    expect(define({ verify: undefined })).toThrow("needs verify");
    expect(define({ input: undefined })).toThrow("needs input");
    expect(define({ method: "PUT" })).toThrow('method must be "POST" or "GET"');
    expect(define({ maxBodyBytes: 0 })).toThrow("maxBodyBytes");
    expect(define({ replay: { ttlMs: 0 } })).toThrow("replay.ttlMs");
  });

  it("fails on guard and output, which a webhook would silently ignore", () => {
    expect(define({ guard: () => Effect.void, replay: false })).toThrow(
      "guard is not an option of a webhook",
    );
    expect(define({ output: Action, replay: false })).toThrow(
      "output is not an option of a webhook",
    );
  });

  it("checks the rateLimit of a webhook, also when replay is off", () => {
    expect(
      define({ replay: false, rateLimit: { per: "ip", max: 0, windowMs: 1 } }),
    ).toThrow("each rateLimit needs per");
  });
});

describe("a service with a middleware", () => {
  it("skips the middleware for a webhook, which runs an action in-process with the system actor it provides", async () => {
    let resolved = 0;
    const Authenticated = Brick.Middleware({
      provides: Actor,
      error: Brick.Unauthorized,
      resolve: () => {
        resolved++;
        return Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
      },
    });
    const service = Brick.Service("integrations", {
      middleware: [Authenticated],
    });
    const record = service.action({
      name: "record",
      input: Action,
      output: Schema.String,
      execute: function* ({ input }) {
        return `${(yield* Actor).id}:${input.action}`;
      },
    });
    const recorded: string[] = [];
    integrations(
      {
        execute: ({ input }: { input: { action: string } }) =>
          record.run(input).pipe(
            Effect.provideService(Actor, { id: "system:github" }),
            Effect.flatMap((line) =>
              Effect.sync(() => void recorded.push(line)),
            ),
          ),
      },
      service,
    );
    const app = serve(service);
    expect((await send(app, "evt")).status).toBe(200);
    expect(recorded).toEqual(["system:github:a"]);
    expect(resolved).toBe(0);
    // The action itself is behind the middleware over HTTP.
    const direct = await app.handle(
      new Request("http://localhost/api/integrations/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    expect(direct.status).toBe(401);
    expect(resolved).toBe(1);
  });
});

describe("webhook.run", () => {
  it("runs execute with the given input, skipping verification and the replay check", async () => {
    const { webhook, calls } = integrations();
    for (let i = 0; i < 2; i++)
      await Effect.runPromise(
        webhook.run({ action: "direct" }) as unknown as Effect.Effect<
          unknown,
          unknown
        >,
      );
    expect(calls).toEqual([
      { input: { action: "direct" }, eventId: undefined },
      { input: { action: "direct" }, eventId: undefined },
    ]);
  });
});

describe("where a webhook is listed", () => {
  it("is in OpenAPI with its input and the 401, 409 and 413 responses, and no bearer security", () => {
    const { service } = integrations();
    const spec = Brick.generateOpenApiSpec({ services: [service] });
    const operation = spec.paths["/api/integrations/github"].post;
    expect(operation["x-brick-webhook"]).toBe(true);
    expect(Object.keys(operation.responses)).toEqual(
      expect.arrayContaining(["200", "400", "401", "409", "413", "500", "503"]),
    );
    expect(operation.security).toBeUndefined();
    expect(Object.keys(operation.requestBody.content)).toEqual([
      "application/json",
      "application/x-www-form-urlencoded",
    ]);
  });

  it("is a webhook route in the app's definition", () => {
    const { service } = integrations();
    const app = Brick.App({ services: [service] });
    expect(app.definition.routes).toEqual([
      expect.objectContaining({ action: "github", kind: "webhook" }),
    ]);
  });
});
