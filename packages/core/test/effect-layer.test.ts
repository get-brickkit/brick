import { afterEach, expect, it } from "bun:test";
import { Context, Effect, Layer } from "effect";
import {
  brick,
  defineDatabase,
  defineListener,
  defineService,
  defineServicePlugin,
  getPluginEndpoints,
  outboxTable,
  resetGlobalRegistry,
  syncSchema,
  t,
} from "../src";
import { postJson, track } from "./helpers";

class Greeter extends Context.Service<
  Greeter,
  { readonly greet: (name: string) => string }
>()("Greeter") {}

declare module "../src/effect" {
  interface Register {
    services: Greeter;
  }
}

afterEach(resetGlobalRegistry);

let serial = 0;
function greeterLayer(prefix: string, released: string[]) {
  return Layer.effect(
    Greeter,
    Effect.acquireRelease(
      Effect.succeed({ greet: (name: string) => `${prefix} ${name}` }),
      () => Effect.sync(() => void released.push(prefix)),
    ),
  );
}

it("gives every action the app's layer, one app apart from another, and releases it on stop", async () => {
  const released: string[] = [];
  const make = (prefix: string) => {
    const service = defineService(`layer_${++serial}`);
    const action = service.action({
      name: "hi",
      input: t.Object({ name: t.String() }),
      execute: ({ input }) =>
        Effect.gen(function* () {
          const { greet } = yield* Greeter;
          return { text: greet(input.name) };
        }),
    });
    const app = brick({
      services: [service],
      layer: greeterLayer(prefix, released),
      requestLogging: false,
      docs: false,
    });
    return { app, service, action };
  };
  const hello = make("hello");
  const hey = make("hey");
  const answer = await postJson(hello.app, `/api/${hello.service.name}/hi`, {
    name: "ada",
  });
  expect(await answer.json()).toEqual({ text: "hello ada" });
  expect(await hey.action.run({ name: "bo" })).toEqual({ text: "hey bo" });
  await hello.app.stop();
  await hey.app.stop();
  expect(released.sort()).toEqual(["hello", "hey"]);
});

it("gives listeners the app's layer", async () => {
  const outbox = outboxTable("sqlite");
  const database = defineDatabase({ tables: { outbox } });
  const db: any = database.getDb();
  syncSchema([outbox], db);
  const service = defineService(`layer_${++serial}`, { database });
  const seen: string[] = [];
  const app = track(
    brick({
      services: [service],
      layer: greeterLayer("hi", []),
      events: {
        listeners: [
          defineListener({
            name: "greet",
            on: "greet.event",
            run: ({ payload }) =>
              Effect.gen(function* () {
                const { greet } = yield* Greeter;
                seen.push(greet(String((payload as any).name)));
              }),
          }),
        ],
        dispatch: { timer: false },
      },
      requestLogging: false,
      docs: false,
    }),
  );
  await service.recorder!.transaction(
    db,
    { traceId: "t", source: "s" },
    async (_tx, record) => record("greet.event", { name: "cy" }),
  );
  await app.events!.drain();
  expect(seen).toEqual(["hi cy"]);
});

it("gives the app's layer to a context hook and a plugin endpoint, called directly, and to a webhook", async () => {
  const greeting = Effect.gen(function* () {
    const { greet } = yield* Greeter;
    return greet("you");
  });
  const service = defineService(`layer_${++serial}`, {
    context: () => greeting.pipe(Effect.map((hello) => ({ hello }))),
  });
  const action = service.action({
    name: "ctx",
    execute: ({ ctx }) => ({ text: (ctx as { hello: string }).hello }),
  });
  service.webhook({
    name: "hook",
    replay: false,
    verify: () => true,
    input: t.Object({}),
    execute: () => greeting.pipe(Effect.map((text) => ({ text }))),
  });
  service.use(
    defineServicePlugin({
      name: "greeting",
      setup({ routes }) {
        routes.endpoint({
          name: "raw",
          method: "GET",
          path: "/raw",
          handler: () => greeting,
        });
      },
    }),
  );
  const app = track(
    brick({
      services: [service],
      layer: greeterLayer("hey", []),
      requestLogging: false,
      docs: false,
    }),
  );
  expect(await action.run({})).toEqual({ text: "hey you" });
  const [endpoint] = getPluginEndpoints(service);
  expect(
    await endpoint!.handler({
      request: new Request("http://localhost/"),
    } as any),
  ).toBe("hey you");
  const hooked = await postJson(app, `/api/${service.name}/hook`, {});
  expect(await hooked.json()).toEqual({ text: "hey you" });
});

it("does not leave an earlier app's layer bound to a service a later app without a layer shares", async () => {
  const service = defineService(`layer_${++serial}`);
  const action = service.action({
    name: "hi",
    input: t.Object({ name: t.String() }),
    execute: ({ input }) =>
      Effect.gen(function* () {
        const { greet } = yield* Greeter;
        return { text: greet(input.name) };
      }),
  });
  const first = brick({
    services: [service],
    layer: greeterLayer("first", []),
    requestLogging: false,
    docs: false,
  });
  expect(await action.run({ name: "ada" })).toEqual({ text: "first ada" });
  const second = brick({
    services: [service],
    requestLogging: false,
    docs: false,
  });
  await expect(action.run({ name: "ada" })).rejects.toThrow();
  await second.stop();
  await first.stop();
});
