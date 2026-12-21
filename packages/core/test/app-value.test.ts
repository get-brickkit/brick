import { describe, expect, it, spyOn } from "bun:test";
import { Context, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import * as Brick from "../src";
import { TestApp } from "../src/testing";
import { track } from "./helpers";

class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string) => Effect.Effect<string> }
>()("app-value/Mailer") {}
const mailer = (from: string) =>
  Layer.succeed(Mailer)({ send: (to) => Effect.succeed(`${from}:${to}`) });

const mail = Brick.Service("mail", { uses: [Mailer] });
const send = mail.action({
  name: "send",
  method: "GET",
  execute: () => Mailer.use((service) => service.send("ada")),
});
const quiet = { requestLogging: false, docs: false } as const;
const request = (path: string) => new Request(`http://host${path}`);

describe("an app without a layer whose services use one", () => {
  const app = Brick.App({ ...quiet, services: [mail] });
  // What a call past the compiler, such as the CLI's, meets.
  const forced = app as unknown as Brick.App;
  const missing =
    "nothing provides app-value/Mailer (in the `uses` of mail). Give Brick.App a `layer` that does";

  it("refuses to run, before the first request, and names what is missing", async () => {
    await expect(forced.fetch("http://x/api/mail/send")).rejects.toThrow(
      missing,
    );
    await expect(forced.start()).rejects.toThrow(missing);
    await expect(forced.serve({ port: 0 })).rejects.toThrow(missing);
    expect(() => forced.listen(0)).toThrow(missing);
    expect(app.server).toBeUndefined();
  });

  it("still describes itself, for the CLI", () => {
    expect(app.definition.routes.map(({ path }) => path)).toEqual([
      "/api/mail/send",
    ]);
    expect(app.clientContract()).toBeDefined();
  });

  it("runs in any number of hosts, and stays as it was", async () => {
    app.endpoint({
      method: "GET",
      path: "/late",
      handler: () => Mailer.use((service) => service.send("late")),
    });
    for (const from of ["one", "two"]) {
      const { handler, dispose } = HttpRouter.toWebHandler(
        Brick.layer(app).pipe(Layer.provide(mailer(from))),
        { disableLogger: true },
      );
      const text = async (path: string) =>
        (await handler(request(path), Context.empty() as never)).text();
      expect(await text("/api/mail/send")).toBe(`${from}:ada`);
      expect(await text("/late")).toBe(`${from}:late`);
      await dispose();
    }
    await expect(forced.start()).rejects.toThrow(missing);
  });

  it("is what TestApp takes too, where a call names the service it reaches", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const status = await Effect.runPromise(
      Effect.gen(function* () {
        const { fetch } = yield* TestApp;
        return (yield* Effect.promise(() => fetch("/api/mail/send"))).status;
      }).pipe(Effect.provide(TestApp.layer({ services: [mail] }))),
    );
    expect(status).toBe(500);
    expect(JSON.stringify(log.mock.calls.map(String))).toContain(
      "app-value/Mailer",
    );
    log.mockRestore();
  });
});

describe("an app with a layer", () => {
  it("says at start what a layer it could not check leaves out", async () => {
    const app = track(
      Brick.App({
        ...quiet,
        services: [mail] as Brick.AnyService[],
        layer: Layer.empty,
      }),
    );
    await expect(app.start()).rejects.toThrow(
      "nothing provides app-value/Mailer (in the `uses` of mail)",
    );
  });

  it("runs by itself and in a host, on its own services", async () => {
    const app = track(
      Brick.App({ ...quiet, services: [mail], layer: mailer("own") }),
    );
    expect(await app.runPromise(send.run())).toBe("own:ada");
    const { handler, dispose } = HttpRouter.toWebHandler(Brick.layer(app), {
      disableLogger: true,
    });
    const answer = await handler(
      request("/api/mail/send"),
      Context.empty() as never,
    );
    expect(await answer.text()).toBe("own:ada");
    await dispose();
  });

  it("does nothing until it runs", () => {
    let built = 0;
    Brick.App({
      ...quiet,
      services: [mail],
      layer: Layer.merge(
        mailer("lazy"),
        Layer.effectDiscard(Effect.sync(() => built++)),
      ),
    });
    expect(built).toBe(0);
  });
});

it("Brick.layer refuses what is not an app", () => {
  expect(() =>
    Effect.runSync(
      Effect.scoped(
        Layer.build(
          Brick.layer({ services: [] } as unknown as Brick.App).pipe(
            Layer.provide(HttpRouter.layer),
          ),
        ),
      ),
    ),
  ).toThrow("Brick.layer takes an app made with Brick.App()");
});
