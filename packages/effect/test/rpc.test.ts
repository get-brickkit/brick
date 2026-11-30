import { describe, expect, it } from "bun:test";
import { Cause, Effect, Exit, Schema } from "effect";
import {
  brick,
  defineService,
  defineServicePlugin,
  spanStore,
  useService,
} from "../src";
import { createRpcEnvelope } from "../src/rpc";
import { markAddressSource, clientAddress } from "../src/rate-limit";
import { postJson, track } from "./helpers";

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

function billingService() {
  const billing = defineService("billing", {
    identity: ({ request }) =>
      Effect.succeed(
        request.headers.get("authorization") ? { id: "u1" } : null,
      ),
  });
  const charge = billing.action({
    name: "charge",
    input: Schema.Struct({ cents: Schema.Number }),
    output: Schema.Struct({
      cents: Schema.Number,
      caller: Schema.NullOr(Schema.String),
      user: Schema.NullOr(Schema.String),
    }),
    execute: ({ input, ctx }) =>
      Effect.succeed({
        cents: input.cents,
        caller: ctx.caller ?? null,
        user: ctx.user?.id ?? null,
      }),
  });
  const locked = billing.action({
    name: "locked",
    authorize: ({ ctx }) => Effect.succeed(ctx.user !== null),
    execute: () => Effect.succeed("open"),
  });
  return { billing, charge, locked };
}

describe("useService", () => {
  it("calls another service's actions in-process, as the caller", async () => {
    const { billing, charge } = billingService();
    const client = useService<{ charge: typeof charge }>(billing, {
      from: "orders",
    });
    expect(await run(client.charge({ cents: 5 }))).toEqual({
      cents: 5,
      caller: "orders",
      user: null,
    });
    // Without `from` there is no caller.
    expect(
      await run(
        useService<{ charge: typeof charge }>(billing).charge({ cents: 1 }),
      ),
    ).toMatchObject({ caller: null });
  });

  it("cannot be made to name another caller", async () => {
    const { billing, charge } = billingService();
    const client = useService<{ charge: typeof charge }>(billing, {
      from: "orders",
      context: { caller: "admin" },
    });
    expect(
      await run(client.charge({ cents: 1 }, { caller: "root" })),
    ).toMatchObject({ caller: "orders" });
  });

  it("carries the caller's user, and runs the target's own authorization", async () => {
    const { billing, charge, locked } = billingService();
    const client = useService<{
      charge: typeof charge;
      locked: typeof locked;
    }>(billing, { from: "orders" });
    const denied = await Effect.runPromise(Effect.flip(client.locked()));
    expect(denied).toMatchObject({ code: "UNAUTHORIZED", status: 401 });
    // The target's identity hook decides who the user is, from its request: not the caller's.
    expect(
      await run(
        client.charge(
          { cents: 2 },
          {
            request: new Request("http://localhost", {
              headers: { authorization: "t" },
            }),
          },
        ),
      ),
    ).toMatchObject({ user: null });
  });

  it("gives the target's own validation, with the errors of the call", async () => {
    const { billing, charge } = billingService();
    const client = useService<{ charge: typeof charge }>(billing);
    const exit = await Effect.runPromiseExit(
      (client.charge as (input: unknown) => Effect.Effect<unknown, unknown>)({
        cents: "five",
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("is a defect to call a service that is not registered, or an action it has not got", async () => {
    const { billing } = billingService();
    const client = useService(billing, { from: "orders" });
    const defect = async (effect: Effect.Effect<unknown, unknown>) => {
      const exit = await Effect.runPromiseExit(effect);
      return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "";
    };
    expect(await defect(client.refund({}))).toContain(
      "Action 'refund' does not exist on service 'billing'",
    );
    expect(await defect(useService({ name: "nothing" }).anything())).toContain(
      "Service 'nothing' is not registered",
    );
  });

  it("is not a promise", async () => {
    const { billing } = billingService();
    const client = useService(billing);
    expect(await Promise.resolve(client)).toBe(client);
  });

  it("calls an action from inside another service's action, over HTTP", async () => {
    const { billing, charge } = billingService();
    const orders = defineService("orders");
    orders.action({
      name: "place",
      output: Schema.Struct({ caller: Schema.NullOr(Schema.String) }),
      execute: () =>
        Effect.map(
          useService<{ charge: typeof charge }>(billing, {
            from: "orders",
          }).charge({
            cents: 3,
          }),
          ({ caller }) => ({ caller }),
        ),
    });
    const app = track(
      brick({ services: [billing, orders], requestLogging: false }),
    );
    expect(await (await postJson(app, "/api/orders/place", {})).json()).toEqual(
      {
        caller: "orders",
      },
    );
  });

  it("finds a plugin's action by the path the typed client uses", async () => {
    const service = defineService("pages");
    const greeting = defineServicePlugin({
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
    expect(await run(useService(service).hello())).toBe("hello");
  });

  it("shows as an rpc span inside a traced call", async () => {
    const { billing, charge } = billingService();
    const orders = defineService("orders");
    orders.action({
      name: "place",
      execute: () =>
        useService<{ charge: typeof charge }>(billing).charge({ cents: 1 }),
    });
    const app = track(
      brick({
        services: [billing, orders],
        requestLogging: false,
        telemetry: true,
      }),
    );
    const response = await postJson(app, "/api/orders/place", {});
    const traceId = response.headers.get("x-trace-id")!;
    const names = spanStore
      .spans()
      .filter((span) => span.traceId === traceId)
      .map((span) => span.name);
    expect(names).toContain("rpc billing.charge");
  });
});

describe("the envelope of a call", () => {
  it("carries who, the trace ids and the client address, and nothing of the caller's request", () => {
    const request = new Request("http://localhost/");
    markAddressSource(request, { clientIp: () => "9.9.9.9" });
    const envelope = createRpcEnvelope(
      "orders",
      { traceId: "tr_default" },
      {
        request,
        user: { id: "u" },
        requestId: "req_1",
        logger: undefined as never,
      },
    );
    expect(envelope).toMatchObject({
      caller: "orders",
      traceId: "tr_default",
      user: { id: "u" },
      requestId: "req_1",
    });
    expect(envelope).not.toHaveProperty("request");
    expect(clientAddress(envelope as { request?: Request })).toBe("9.9.9.9");
  });
});
