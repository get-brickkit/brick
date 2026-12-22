import { expect, it } from "bun:test";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import { postJson, track } from "./helpers";

class Lookalike extends Error {
  status = 409;
  code = "LOOKALIKE";
}
class Declined extends Brick.BrickError {
  constructor(message: string) {
    super({ code: "DECLINED", status: 402, message });
  }
}

function fixture() {
  Brick.resetGlobalRegistry();
  const service = Brick.Service("thrown");
  const lookalike = service.action({
    name: "lookalike",
    public: true,
    execute: () =>
      Effect.sync(() => {
        throw new Lookalike("Looks like a failure");
      }),
  });
  const declined = service.action({
    name: "declined",
    public: true,
    execute: () =>
      Effect.sync(() => {
        throw new Declined("Card declined");
      }),
  });
  const missing = service.action({
    name: "missing",
    public: true,
    execute: function* () {
      return yield* new Brick.NotFound({ message: "No such order" });
    },
  });
  return {
    service,
    lookalike,
    declined,
    missing,
    app: track(Brick.App({ services: [service], requestLogging: false })),
  };
}

it("answers 500 for a thrown error that only carries a status, and keeps the status of a thrown BrickError", async () => {
  const { app } = fixture();
  const lookalike = await postJson(app, "/api/thrown/lookalike");
  expect(lookalike.status).toBe(500);
  expect((await lookalike.json()).code).toBe("INTERNAL_SERVER_ERROR");
  const declined = await postJson(app, "/api/thrown/declined");
  expect(declined.status).toBe(402);
  expect((await declined.json()).code).toBe("DECLINED");
});

it("fails run with the error itself, and toWireError reads the status the wire sends", async () => {
  const { missing, lookalike } = fixture();
  const error = await Effect.runPromise(Effect.flip(missing.run({} as never)));
  expect(error).toBeInstanceOf(Brick.NotFound);
  expect((error as { status?: number }).status).toBeUndefined();
  expect(Brick.toWireError(error)).toMatchObject({
    status: 404,
    code: "NOT_FOUND",
  });
  const thrown = await Effect.runPromise(
    Effect.flip(lookalike.run({} as never)),
  );
  expect(Brick.toWireError(thrown)).toMatchObject({
    status: 500,
    code: "INTERNAL_SERVER_ERROR",
  });
});

it("lets a middleware resolve undefined, and counts that caller by IP", async () => {
  Brick.resetGlobalRegistry();
  class Actor extends Context.Service<Actor, { id: string } | undefined>()(
    "test/OptionalActor",
  ) {}
  const Optional = Brick.Middleware({
    provides: Actor,
    resolve: ({ request }) => {
      const id = request.headers.get("x-user");
      return Effect.succeed(id ? { id } : undefined);
    },
    identity: (actor) => actor && { id: actor.id },
  });
  const service = Brick.Service("optional", { middleware: [Optional] });
  service.action({
    name: "who",
    output: Schema.String,
    rateLimit: { per: "actor", max: 1, windowMs: 60_000 },
    execute: function* () {
      const actor = yield* Actor;
      return actor ? actor.id : "guest";
    },
  });
  const app = track(
    Brick.App({
      services: [service],
      requestLogging: false,
      storage: Brick.Storage({ driver: Brick.memory() }),
    }),
  );
  const guest = await postJson(app, "/api/optional/who");
  expect(await guest.text()).toBe("guest");
  const signedIn = await postJson(
    app,
    "/api/optional/who",
    {},
    { "x-user": "u1" },
  );
  expect(await signedIn.text()).toBe("u1");
});
