import { describe, expect, it, setSystemTime } from "bun:test";
import { Context, Effect } from "effect";
import * as Brick from "../src";
import { track } from "./helpers";

const ada = { id: "u1", name: "Ada" };
const withHeader = (value?: string) =>
  new Request("http://localhost/x", {
    headers:
      value === undefined ? {} : { [Brick.DASHBOARD_IDENTITY_HEADER]: value },
  });

describe("dashboardUser", () => {
  it("reads the user the dashboard signed", () => {
    expect(
      Brick.dashboardUser(
        withHeader(Brick.signDashboardIdentity({ user: ada })),
      ),
    ).toEqual(ada);
    expect(
      Brick.dashboardUser(withHeader(Brick.signDashboardIdentity({}))),
    ).toBeUndefined();
  });

  it("is undefined for a missing, malformed, forged, tampered or stale header", () => {
    const signed = Brick.signDashboardIdentity({ user: ada });
    const [payload, mac] = signed.split(".") as [string, string];
    const forged = Buffer.from(
      JSON.stringify({ user: { id: "root" }, exp: Date.now() + 60_000 }),
    ).toString("base64url");
    for (const value of [
      undefined,
      "",
      "garbage",
      `${payload}.`,
      `.${mac}`,
      `${forged}.${mac}`,
      `${payload}.${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`,
      `${payload}x.${mac}`,
      Brick.signDashboardIdentity({ user: ada }, Date.now() - 120_000),
    ])
      expect(Brick.dashboardUser(withHeader(value))).toBeUndefined();
  });
});

it("checks the signature's age when the request arrived, not after a slow body", () => {
  const request = withHeader(Brick.signDashboardIdentity({ user: ada }));
  Brick.markDashboardArrival(request);
  try {
    setSystemTime(new Date(Date.now() + 120_000));
    expect(Brick.dashboardUser(request)).toEqual(ada);
    expect(
      Brick.dashboardUser(
        withHeader(request.headers.get(Brick.DASHBOARD_IDENTITY_HEADER)!),
      ),
    ).toBeUndefined();
  } finally {
    setSystemTime();
  }
});

describe("action({ dashboard: true })", () => {
  function app() {
    const service = Brick.Service("admin");
    service.action({
      name: "whoami",
      dashboard: true,
      execute: ({ ctx }) =>
        Effect.succeed({ user: ctx.dashboard?.user ?? null }),
    });
    service.action({
      name: "open",
      execute: ({ ctx }) =>
        Effect.succeed({ user: ctx.dashboard?.user ?? null }),
    });
    return {
      service,
      app: track(Brick.App({ services: [service], requestLogging: false })),
    };
  }
  const call = (
    server: ReturnType<typeof app>["app"],
    action: string,
    header?: string,
  ) =>
    server.handle(
      new Request(`http://localhost/api/admin/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(header === undefined
            ? {}
            : { [Brick.DASHBOARD_IDENTITY_HEADER]: header }),
        },
        body: "{}",
      }),
    );

  it("answers a call the dashboard signed, with ctx.dashboard.user", async () => {
    const response = await call(
      app().app,
      "whoami",
      Brick.signDashboardIdentity({ user: ada }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: ada });
  });

  it("refuses with 401 a call with no, or a forged, dashboard identity", async () => {
    const { app: server } = app();
    const signed = Brick.signDashboardIdentity({ user: ada });
    for (const header of [undefined, "forged.header", `${signed}x`]) {
      const response = await call(server, "whoami", header);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        code: "UNAUTHORIZED",
        message: "Action 'whoami' is only for the dashboard",
      });
    }
  });

  it("leaves other actions open, with ctx.dashboard only when signed", async () => {
    const { app: server } = app();
    expect(await (await call(server, "open")).json()).toEqual({ user: null });
    expect(await (await call(server, "open", "forged.header")).json()).toEqual({
      user: null,
    });
    expect(
      await (
        await call(server, "open", Brick.signDashboardIdentity({ user: ada }))
      ).json(),
    ).toEqual({ user: ada });
  });

  it("reads DashboardIdentity in a public dashboard action, though the service's middleware refuses everyone", async () => {
    class Actor extends Context.Service<Actor, { id: string }>()(
      "test/Actor",
    ) {}
    const service = Brick.Service("gated", {
      middleware: [
        Brick.Middleware({
          provides: Actor,
          resolve: () =>
            Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
        }),
      ],
    });
    service.action({
      name: "whoami",
      dashboard: true,
      public: true,
      execute: function* () {
        return { user: (yield* Brick.DashboardIdentity)?.user ?? null };
      },
    });
    const server = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const call = (header?: string) =>
      server.handle(
        new Request("http://localhost/api/gated/whoami", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(header === undefined
              ? {}
              : { [Brick.DASHBOARD_IDENTITY_HEADER]: header }),
          },
          body: "{}",
        }),
      );
    const signed = await call(Brick.signDashboardIdentity({ user: ada }));
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({ user: ada });
    expect((await call()).status).toBe(401);
  });

  it("documents the 401 in OpenAPI", () => {
    const { service } = app();
    const spec = Brick.generateOpenApiSpec({ services: [service] });
    const responses = spec.paths["/api/admin/whoami"].post.responses;
    expect(responses["401"]).toBeDefined();
    expect(spec.paths["/api/admin/open"].post.responses["401"]).toBeUndefined();
  });

  it("passes the dashboard identity on through a call to another service", async () => {
    const admin = Brick.Service("admin");
    const whoami = admin.action({
      name: "whoami",
      dashboard: true,
      execute: ({ ctx }) =>
        Effect.succeed({ user: ctx.dashboard?.user ?? null }),
    });
    const front = Brick.Service("front");
    front.action({
      name: "relay",
      execute: ({ ctx }) => whoami.run(undefined, ctx),
    });
    const server = track(
      Brick.App({ services: [admin, front], requestLogging: false }),
    );
    const relay = (header?: string) =>
      server.handle(
        new Request("http://localhost/api/front/relay", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(header ? { [Brick.DASHBOARD_IDENTITY_HEADER]: header } : {}),
          },
          body: "{}",
        }),
      );
    const signed = await relay(Brick.signDashboardIdentity({ user: ada }));
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({ user: ada });
    expect((await relay()).status).toBe(401);
  });

  it("refuses an in-process call without a dashboard context", async () => {
    const service = Brick.Service("inproc");
    const whoami = service.action({
      name: "whoami",
      dashboard: true,
      execute: ({ ctx }) => Effect.succeed(ctx.dashboard?.user?.id),
    });
    await expect(Effect.runPromise(whoami.run())).rejects.toMatchObject({
      _tag: "Unauthorized",
    });
    expect(
      await Effect.runPromise(
        whoami.run(undefined, { dashboard: { user: ada } }),
      ),
    ).toBe("u1");
  });
});
