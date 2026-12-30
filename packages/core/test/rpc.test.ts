import { describe, expect, it, onTestFinished } from "bun:test";
import { Cause, Context, Effect, Exit, Schema } from "effect";
import * as Brick from "../src";
import { createRpcEnvelope } from "../src/rpc";
import { markAddressSource, clientAddress } from "../src/rate-limit";
import { postJson, track } from "./helpers";
import { recordSpans } from "./record-spans";

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: ({ request }) =>
    request.headers.get("authorization")
      ? Effect.succeed({ id: "u1" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
});

function billingService() {
  const billing = Brick.Service("billing", { middleware: [Authenticated] });
  const charge = billing.action({
    name: "charge",
    public: true,
    input: Schema.Struct({ cents: Schema.Number }),
    output: Schema.Struct({
      cents: Schema.Number,
      caller: Schema.NullOr(Schema.String),
    }),
    execute: ({ input, ctx }) =>
      Effect.succeed({ cents: input.cents, caller: ctx.caller ?? null }),
  });
  const locked = billing.action({
    name: "locked",
    execute: function* () {
      return (yield* Actor).id;
    },
  });
  return { billing, charge, locked };
}

describe("useService", () => {
  it("calls another service's actions in-process, as the caller", async () => {
    const { billing, charge } = billingService();
    const client = Brick.useService<{ charge: typeof charge }>(billing, {
      from: "orders",
    });
    expect(await run(client.charge({ cents: 5 }))).toEqual({
      cents: 5,
      caller: "orders",
    });
    // Without `from` there is no caller.
    expect(
      await run(
        Brick.useService<{ charge: typeof charge }>(billing).charge({
          cents: 1,
        }),
      ),
    ).toMatchObject({ caller: null });
  });

  it("cannot be made to name another caller", async () => {
    const { billing, charge } = billingService();
    const client = Brick.useService<{ charge: typeof charge }>(billing, {
      from: "orders",
      context: { caller: "admin" },
    });
    expect(
      await run(client.charge({ cents: 1 }, { caller: "root" })),
    ).toMatchObject({ caller: "orders" });
  });

  it("carries the caller's actor, and runs the target's own middleware", async () => {
    const { billing, locked } = billingService();
    const client = Brick.useService<{ locked: typeof locked }>(billing, {
      from: "orders",
    });
    const denied = await run(Effect.flip(client.locked()));
    expect(denied).toMatchObject({ _tag: "Unauthorized" });
    // An actor the caller provides is the one the target sees.
    expect(
      await run(
        Effect.provideService(client.locked(), Actor, { id: "carried" }),
      ),
    ).toBe("carried");
    // The caller's request does not cross: the target's middleware cannot resolve from it.
    const request = new Request("http://localhost", {
      headers: { authorization: "t" },
    });
    expect(
      await run(Effect.flip(client.locked(undefined, { request }))),
    ).toMatchObject({ _tag: "Unauthorized" });
  });

  it("gives a service that shares the caller's Actor the caller's actor, without resolving it again", async () => {
    const { billing, locked } = billingService();
    const orders = Brick.Service("orders", { middleware: [Authenticated] });
    orders.action({
      name: "place",
      execute: function* () {
        return yield* Brick.useService<{ locked: typeof locked }>(billing, {
          from: "orders",
        }).locked();
      },
    });
    const app = track(
      Brick.App({ services: [billing, orders], requestLogging: false }),
    );
    // Billing's middleware would refuse a request-less call: it succeeds because it takes the actor orders resolved.
    const response = await postJson(
      app,
      "/api/orders/place",
      {},
      { authorization: "t" },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("u1");
    expect((await postJson(app, "/api/orders/place", {})).status).toBe(401);
  });

  it("gives the target's own validation, with the errors of the call", async () => {
    const { billing, charge } = billingService();
    const client = Brick.useService<{ charge: typeof charge }>(billing);
    const error = await Effect.runPromise(
      Effect.flip(
        (client.charge as (input: unknown) => Effect.Effect<unknown, unknown>)({
          cents: "five",
        }),
      ),
    );
    expect(error).toMatchObject({
      _tag: "ValidationError",
      errors: [{ path: "/cents" }],
    });
  });

  it("is a defect to call a service that is not registered, or an action it has not got", async () => {
    const { billing } = billingService();
    const client = Brick.useService(billing, { from: "orders" });
    const defect = async (effect: Effect.Effect<unknown, unknown>) => {
      const exit = await Effect.runPromiseExit(effect);
      return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "";
    };
    expect(await defect(client.refund({}))).toContain(
      "Action 'refund' does not exist on service 'billing'",
    );
    expect(
      await defect(Brick.useService({ name: "nothing" }).anything()),
    ).toContain("Service 'nothing' is not registered");
  });

  it("is not a promise", async () => {
    const { billing } = billingService();
    const client = Brick.useService(billing);
    expect(await Promise.resolve(client)).toBe(client);
  });

  it("calls an action from inside another service's action, over HTTP", async () => {
    const { billing, charge } = billingService();
    const orders = Brick.Service("orders");
    orders.action({
      name: "place",
      output: Schema.Struct({ caller: Schema.NullOr(Schema.String) }),
      execute: () =>
        Effect.map(
          Brick.useService<{ charge: typeof charge }>(billing, {
            from: "orders",
          }).charge({
            cents: 3,
          }),
          ({ caller }) => ({ caller }),
        ),
    });
    const app = track(
      Brick.App({ services: [billing, orders], requestLogging: false }),
    );
    expect(await (await postJson(app, "/api/orders/place", {})).json()).toEqual(
      {
        caller: "orders",
      },
    );
  });

  it("finds a plugin's action by the path the typed client uses", async () => {
    const service = Brick.Service("pages");
    const greeting = Brick.ServicePlugin({
      name: "greeting",
      setup({ routes }) {
        return {
          hello: routes.action({
            name: "hello",
            method: "GET",
            path: "/hello",
            output: Schema.String,
            execute: () => Effect.succeed("hello"),
          }),
        };
      },
    });
    service.use(greeting);
    expect(await run(Brick.useService(service).hello())).toBe("hello");
  });

  it("shows as an rpc span inside a traced call", async () => {
    const { billing, charge } = billingService();
    const orders = Brick.Service("orders");
    orders.action({
      name: "place",
      execute: () =>
        Brick.useService<{ charge: typeof charge }>(billing).charge({
          cents: 1,
        }),
    });
    onTestFinished(recordSpans());
    const app = track(
      Brick.App({
        services: [billing, orders],
        requestLogging: false,
      }),
    );
    const response = await postJson(app, "/api/orders/place", {});
    const traceId = response.headers.get("x-trace-id")!;
    const names = Brick.spanStore
      .spans()
      .filter((span) => span.traceId === traceId)
      .map((span) => span.name);
    expect(names).toContain("rpc billing.charge");
  });
});

describe("the envelope of a call", () => {
  it("carries the caller, the trace ids and the client address, and nothing of the caller's request", () => {
    const request = new Request("http://localhost/");
    markAddressSource(request, { clientIp: () => "9.9.9.9" });
    const envelope = createRpcEnvelope(
      "orders",
      { traceId: "tr_default" },
      {
        request,
        requestId: "req_1",
      },
    );
    expect(envelope).toMatchObject({
      caller: "orders",
      traceId: "tr_default",
      requestId: "req_1",
    });
    expect(envelope).not.toHaveProperty("request");
    expect(clientAddress(envelope as { request?: Request })).toBe("9.9.9.9");
  });
});
