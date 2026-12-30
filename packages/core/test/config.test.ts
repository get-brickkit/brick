import { describe, expect, it, onTestFinished, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Redacted,
  Schema,
} from "effect";
import { HttpRouter } from "effect/http";
import * as Brick from "../src";
import { files, s3 } from "../../files/src";
import { configNames } from "../src/config";
import { TestApp } from "../src/testing";
import { get, track } from "./helpers";
import { schedule, scheduleTable } from "../../schedules/src";
import { workflowEngine } from "../../workflows/src";
import {
  hmacSignature,
  standardWebhooks,
  stripeSignature,
  twilioSignature,
  webhook,
} from "../../webhooks/src";
import { redisBroker } from "../../sockets/src";

const quiet = { requestLogging: false, docs: false } as const;
const env = (values: Record<string, string>) =>
  ConfigProvider.layer(ConfigProvider.fromEnvRecord(values));
const started = async (options: Brick.AppOptions) => {
  const app = track(Brick.App({ ...quiet, ...options }));
  await app.start();
  return app;
};
/** The message a start fails with, and everything else the error carries. */
const refused = async (options: Brick.AppOptions) => {
  const error = await started(options).then(
    () => {
      throw new Error("the app started");
    },
    (problem: Error) => problem,
  );
  return {
    message: error.message,
    all: `${Bun.inspect(error, { depth: 20 })} ${JSON.stringify(error)} ${error.stack}`,
  };
};

const WRONG = "sup3r-secret-value";
const notes = sqliteTable("notes", { id: text("id").primaryKey() });

describe("ctx.config", () => {
  it("holds the values in every part of a service, read once from the app's provider", async () => {
    let reads = 0;
    const seen: Record<string, string> = {};
    const database = Brick.Database("main", {
      sqlite: ":memory:",
      tables: {
        outbox: Brick.outboxTable("sqlite"),
        schedules: scheduleTable("sqlite"),
      },
    });
    const service = Brick.Service("pay", {
      database,
      config: {
        key: Config.Redacted("KEY").pipe(Config.map((key) => (reads++, key))),
        port: Config.Port("PORT").pipe(Config.withDefault(4000)),
      },
    });
    const note = (
      part: string,
      ctx: { config: { key: Redacted.Redacted<string>; port: number } },
    ) =>
      Effect.sync(() => {
        seen[part] = `${Redacted.value(ctx.config.key)}:${ctx.config.port}`;
      });
    service.action({
      name: "charge",
      guard: ({ ctx }) => note("guard", ctx),
      execute: function* ({ ctx }) {
        yield* note("action", ctx);
        yield* Brick.emitEvent("pay.charged", {});
      },
    });
    service.listener({
      name: "hear",
      on: "pay.charged",
      run: ({ ctx }) => note("listener", ctx),
    });
    schedule(service, {
      name: "tick",
      every: "1h",
      run: ({ ctx }) => note("schedule", ctx),
    });
    webhook(service, {
      name: "hook",
      verify: () => Effect.succeed(true),
      replay: false,
      input: Schema.Struct({}),
      execute: ({ ctx }) => note("webhook", ctx),
    });
    const app = await started({
      services: [service],
      events: { dispatch: { timer: false } },
      layer: Layer.effectDiscard(Brick.syncSchema(database)).pipe(
        Layer.provide(database.layer),
        Layer.merge(env({ KEY: "k" })),
      ),
    });
    const post = (path: string) =>
      app.handle(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
    expect((await post("/api/pay/charge")).status).toBe(200);
    expect((await post("/api/pay/hook")).status).toBe(200);
    await app.events!.drain();
    await app.events!.schedules!.drain();
    expect(seen).toEqual({
      guard: "k:4000",
      action: "k:4000",
      webhook: "k:4000",
      listener: "k:4000",
      schedule: "k:4000",
    });
    expect(reads).toBe(1);
  });

  it("is not there for a service without config, and is refused when it is not a Config", async () => {
    let ctx: object = {};
    const plain = Brick.Service("plain");
    const look = plain.action({
      name: "look",
      execute: (call) => Effect.sync(() => void (ctx = call.ctx)),
    });
    await Effect.runPromise(look.run());
    expect(ctx).not.toHaveProperty("config");
    expect(() =>
      Brick.Service("wrong", { config: { key: "sk_live" } as never }),
    ).toThrow("config.key is not an Effect Config");
  });

  it("belongs to the app: two apps of one service read their own", async () => {
    const service = Brick.Service("who", {
      config: { name: Config.String("NAME") },
    });
    const ask = service.action({
      name: "ask",
      execute: ({ ctx }) => Effect.succeed(ctx.config.name),
    });
    const one = await started({
      services: [service],
      layer: env({ NAME: "1" }),
    });
    const two = await started({
      services: [service],
      layer: env({ NAME: "2" }),
    });
    expect(await one.runPromise(ask.run() as Effect.Effect<string>)).toBe("1");
    expect(await two.runPromise(ask.run() as Effect.Effect<string>)).toBe("2");
  });

  it("comes from the host's provider in a host", async () => {
    const service = Brick.Service("hosted", {
      config: { name: Config.String("NAME") },
    });
    service.action({
      name: "ask",
      method: "GET",
      output: Schema.String,
      execute: ({ ctx }) => Effect.succeed(ctx.config.name),
    });
    const app = Brick.App({ ...quiet, services: [service] });
    const { handler, dispose } = HttpRouter.toWebHandler(
      Brick.layer(app).pipe(Layer.provide(env({ NAME: "host" }))),
      { disableLogger: true },
    );
    const answer = await handler(
      new Request("http://host/api/hosted/ask"),
      Context.empty(),
    );
    expect(await answer.text()).toBe("host");
    await dispose();
    const failing = HttpRouter.toWebHandler(
      Brick.layer(app).pipe(Layer.provide(env({}))),
      { disableLogger: true },
    );
    await expect(
      failing.handler(
        new Request("http://host/api/hosted/ask"),
        Context.empty(),
      ),
    ).rejects.toThrow("Missing required config: NAME.");
  });
});

describe("the check at start", () => {
  it("lists every problem of every place at once, missing first", async () => {
    const hooks = Brick.Service("hooks", {
      config: { a: Config.Redacted("SERVICE_A"), port: Config.Port("PORT") },
    });
    for (const [name, verify] of Object.entries({
      hmac: hmacSignature({
        header: "x",
        secret: [Config.Redacted("HMAC_1"), Config.String("HMAC_2")],
      }),
      standard: standardWebhooks({ secret: Config.Redacted("STANDARD") }),
      stripe: stripeSignature({ secret: Config.Redacted("STRIPE") }),
      twilio: twilioSignature({
        authToken: Config.Redacted("TWILIO"),
        url: "http://x",
      }),
    }))
      webhook(hooks, {
        name,
        verify,
        replay: false,
        input: Schema.Struct({}),
        execute: () => Effect.void,
      });
    const { message } = await refused({
      services: [
        hooks,
        Brick.Service("stored", {
          database: Brick.Database("pg", {
            postgres: Config.Redacted("DATABASE_URL"),
            tables: { notes },
          }),
          storage: Brick.Storage({
            driver: Brick.redis({ url: Config.String("CACHE_URL") }),
          }),
        }),
        Brick.Service("c", {
          uses: [
            files("receipts", {
              driver: s3({
                bucket: Config.String("BUCKET"),
                secretAccessKey: Config.Redacted("S3_SECRET"),
              }),
            }),
          ],
        }),
      ],
      plugins: [
        Brick.Plugin({
          name: "@acme/plug",
          config: { key: Config.Redacted("PLUGIN_KEY") },
          app: () => {},
        })(),
      ],
      sockets: {
        broker: redisBroker({ url: Config.Redacted("BROKER_URL") }),
      },
      layer: env({ PORT: "eighty", HMAC_2: "set" }),
    });
    expect(message).toBe(
      "Missing required config: SERVICE_A, HMAC_1, STANDARD, STRIPE, TWILIO, PLUGIN_KEY, DATABASE_URL, CACHE_URL, BUCKET, S3_SECRET, BROKER_URL. Set them in .env (local) or the environment (prod); Invalid config: PORT (Expected a string representing a finite number)",
    );
  });

  it("knows a Config that only the app lists, for what a middleware, an endpoint or a layer reads", async () => {
    const resendKey = Config.Redacted("RESEND_KEY");
    const options: Brick.AppOptions = {
      services: [
        Brick.Service("a", { config: { key: Config.String("A_KEY") } }),
      ],
      config: { resendKey, port: Config.Port("MAIL_PORT") },
      endpoints: [
        {
          method: "GET",
          path: "/key",
          handler: () => Effect.map(Effect.orDie(resendKey), Redacted.value),
        },
      ],
    };
    const { message, all } = await refused({
      ...options,
      layer: env({ MAIL_PORT: WRONG }),
    });
    expect(message).toBe(
      "Missing required config: A_KEY, RESEND_KEY. Set them in .env (local) or the environment (prod); Invalid config: MAIL_PORT (Expected a string representing a finite number)",
    );
    expect(all).not.toContain(WRONG);
    // A layer that is the first to miss one says the same.
    expect(
      (
        await refused({
          ...options,
          layer: Layer.effectDiscard(resendKey).pipe(
            Layer.provide(env({ MAIL_PORT: "25" })),
          ),
        })
      ).message,
    ).toContain("A_KEY, RESEND_KEY");
    const app = await started({
      ...options,
      layer: env({ A_KEY: "a", RESEND_KEY: "re_1", MAIL_PORT: "25" }),
    });
    expect(await (await get(app, "/key")).text()).toBe("re_1");
  });

  it("checks what the app lists in a host, and shows it nowhere", async () => {
    const options = {
      ...quiet,
      services: [Brick.Service("listed")],
    };
    const config = { resendKey: Config.Redacted("RESEND_KEY") };
    const app = Brick.App({ ...options, config });
    const { handler } = HttpRouter.toWebHandler(
      Brick.layer(app).pipe(Layer.provide(env({}))),
      { disableLogger: true },
    );
    await expect(
      handler(new Request("http://host/_health"), Context.empty()),
    ).rejects.toThrow("Missing required config: RESEND_KEY.");
    // As for the config of a service: neither document has it.
    const without = Brick.App(options);
    expect(app.architecture()).toEqual(without.architecture());
    expect(app.openApiDocument()).toEqual(without.openApiDocument());
  });

  it("refuses to list what is not a Config", () => {
    expect(() => Brick.App({ config: { key: "sk_live" } as never })).toThrow(
      "config.key is not an Effect Config",
    );
  });

  it("lists them all when a layer of the app is the first to miss one", async () => {
    const database = Brick.Database("engine", {
      sqlite: Config.String("DATABASE_FILE"),
      tables: { notes },
    });
    const { message } = await refused({
      services: [
        Brick.Service("a", { database, config: { b: Config.String("B_KEY") } }),
      ],
      layer: workflowEngine(database),
    });
    expect(message).toStartWith(
      "Missing required config: B_KEY, DATABASE_FILE. Set them in .env (local) or the environment (prod). If a ConfigProvider in the app's `layer`",
    );
  });

  it("lists them with what a layer of your own reads, and without the value it quotes", async () => {
    const service = Brick.Service("a", {
      config: { key: Config.String("A_KEY") },
    });
    const reading = (config: Config.Config<unknown>) =>
      Layer.effectDiscard(config);
    expect(
      (
        await refused({
          services: [service],
          layer: reading(Config.Redacted("MAIL_KEY")),
        })
      ).message,
    ).toBe(
      "Missing required config: A_KEY, MAIL_KEY. Set them in .env (local) or the environment (prod)",
    );
    const { message, all } = await refused({
      services: [service],
      layer: Layer.provide(
        reading(
          Config.schema(
            Schema.String.check(
              Schema.makeFilter((value: string) => `${value} is bad`),
            ),
            "MAIL_URL",
          ),
        ),
        env({ MAIL_URL: WRONG }),
      ),
    });
    expect(message).toContain("MAIL_URL");
    expect(all).not.toContain(WRONG);
  });

  // Each wrong value, and what the message may say of it.
  const cases: Record<string, [Config.Config<unknown>, string?]> = {
    Port: [Config.Port("V"), "Expected a string representing a finite number"],
    Int: [Config.Int("V"), "Expected a string representing a finite number"],
    URL: [Config.URL("V"), "Expected a valid URL string"],
    Literals: [Config.Literals(["a", "b"], "V"), 'Expected "a" | "b"'],
    Boolean: [
      Config.Boolean("V"),
      'Expected "true" | "yes" | "on" | "1" | "y" | "false" | "no" | "off" | "0" | "n"',
    ],
    Date: [Config.Date("V"), "Expected a valid Date"],
    pattern: [
      Config.schema(Schema.String.check(Schema.isPattern(/^sk_/)), "V"),
      "Expected a string matching the RegExp ^sk_",
    ],
    Redacted: [
      Config.schema(
        Schema.Redacted(Schema.String.check(Schema.isPattern(/^sk_/))),
        "V",
      ),
      "Expected a string matching the RegExp ^sk_",
    ],
    "a check whose own message holds the value": [
      Config.schema(
        Schema.String.check(
          Schema.makeFilter((value: string) => `${value.toUpperCase()} is bad`),
        ),
        "V",
      ),
    ],
    "a function that throws the value": [
      Config.String("V").pipe(
        Config.map((value) => {
          throw new Error(`cannot use ${value}`);
        }),
      ),
    ],
  };
  for (const [name, [config, expected]] of Object.entries(cases))
    it(`never shows a wrong value: ${name}`, async () => {
      const { message, all } = await refused({
        services: [Brick.Service("wrong", { config: { v: config } })],
        layer: env({ V: WRONG }),
      });
      expect(message).toBe(
        `Invalid config: V${expected ? ` (${expected})` : ""}`,
      );
      expect(all.toLowerCase()).not.toContain(WRONG);
    });

  it("does not show a value in the name of a variable it picks", async () => {
    const config = Config.String("STAGE").pipe(
      Config.flatMap((stage) => Config.String(`${stage}_HOST`)),
    );
    const { message, all } = await refused({
      services: [Brick.Service("staged", { config: { config } })],
      layer: env({ STAGE: WRONG }),
    });
    expect(message).toStartWith(
      "Missing required config: a variable that STAGE picks.",
    );
    expect(all).not.toContain(WRONG);
  });

  it("starts with defaults, and once the values are there", async () => {
    const service = Brick.Service("fine", {
      config: {
        a: Config.String("A").pipe(Config.withDefault("a")),
        b: Config.option(Config.String("B")),
        c: Config.Port("C"),
      },
    });
    await started({ services: [service], layer: env({ C: "80" }) });
  });

  it("does not need the values to import the app, describe it or answer a call before a start", async () => {
    const service = Brick.Service("lazy", {
      config: { key: Config.Redacted("LAZY_KEY") },
    });
    service.action({
      name: "ok",
      method: "GET",
      execute: () => Effect.succeed({ ok: true }),
    });
    const app = track(Brick.App({ ...quiet, services: [service] }));
    expect(app.openApiDocument().paths).toHaveProperty("/api/lazy/ok");
    expect((await get(app, "/api/lazy/ok")).status).toBe(200);
    // The start still checks, though that call built the app.
    await expect(app.start()).rejects.toThrow(
      "Missing required config: LAZY_KEY.",
    );
  });

  it("refuses the secrets option of 0.17", () => {
    const options = { services: [], secrets: { validate: false } };
    expect(() => Brick.App(options)).toThrow("`secrets` is gone");
  });
});

describe("the check at start, before the schema changes", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "brick-start-check-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const migration = join(dir, "drizzle", "20260101000000_init");
    mkdirSync(migration, { recursive: true });
    writeFileSync(
      join(migration, "migration.sql"),
      "CREATE TABLE notes (id text PRIMARY KEY);",
    );
    const file = join(dir, "app.db");
    const database = Brick.Database("main", {
      sqlite: file,
      tables: { notes },
    });
    let reads = 0;
    const hooks = Brick.Service("hooks", {
      database,
      config: {
        secret: Config.Redacted("HOOK_SECRET").pipe(
          Config.map((secret) => (reads++, secret)),
        ),
      },
    });
    const provided = <A>(effect: Effect.Effect<A, unknown, any>) =>
      Layer.effectDiscard(effect).pipe(
        Layer.provide(database.layer),
      ) as Layer.Layer<never, unknown>;
    return {
      file,
      services: [hooks],
      migrated: provided(Brick.migrateDatabase(database, join(dir, "drizzle"))),
      patched: (ran: string[]) =>
        provided(
          Brick.runPatches(database, [
            Brick.Patch({
              name: "fill",
              run: () => Effect.sync(() => void ran.push("fill")),
            }),
          ]),
        ),
      reads: () => reads,
      tables: () => {
        const db = new Database(file);
        const rows = db
          .query("select name from sqlite_master where type = 'table'")
          .all() as { name: string }[];
        db.close();
        return rows.map(({ name }) => name);
      },
    };
  };

  it("opens no database when the app has no layer", async () => {
    const { file, services } = setup();
    expect((await refused({ services })).message).toStartWith(
      "Missing required config: HOOK_SECRET.",
    );
    expect(existsSync(file)).toBe(false);
  });

  it("applies no migration and no patch of the app's layer", async () => {
    const { services, migrated, patched, tables } = setup();
    expect((await refused({ services, layer: migrated })).message).toStartWith(
      "Missing required config: HOOK_SECRET.",
    );
    expect(tables()).toEqual([]);
    const ran: string[] = [];
    await refused({ services, layer: patched(ran) });
    expect(ran).toEqual([]);
    expect(tables()).toEqual([]);
  });

  it("applies none in a host, whose provider counts", async () => {
    const { services, migrated, tables } = setup();
    const app = Brick.App({ ...quiet, services, layer: migrated });
    const serve = (values: Record<string, string>) =>
      HttpRouter.toWebHandler(
        Brick.layer(app).pipe(Layer.provide(env(values))),
        { disableLogger: true },
      );
    const health = () => new Request("http://host/_health");
    await expect(serve({}).handler(health(), Context.empty())).rejects.toThrow(
      "Missing required config: HOOK_SECRET.",
    );
    expect(tables()).toEqual([]);
    const { handler, dispose } = serve({ HOOK_SECRET: "s" });
    expect((await handler(health(), Context.empty())).status).toBe(200);
    expect(tables()).toContain("notes");
    await dispose();
  });

  it("migrates with the provider around the migration, and reads each value once", async () => {
    const { services, migrated, reads, tables } = setup();
    await started({
      services,
      layer: Layer.provideMerge(migrated, env({ HOOK_SECRET: "s" })),
    });
    expect(tables()).toContain("notes");
    expect(reads()).toBe(1);
  });

  it("says where a provider beside the migration has to go", async () => {
    const { services, migrated, tables } = setup();
    const layer = Layer.merge(migrated, env({ HOOK_SECRET: "s" }));
    expect((await refused({ services, layer })).message).toContain(
      "provide it around the whole of it",
    );
    expect(tables()).toEqual([]);
  });

  it("warns once about a provider beside the migrations and patches when none is pending", async () => {
    const { services, migrated, patched } = setup();
    const provider = env({ HOOK_SECRET: "s" });
    const applied = Layer.provideMerge(patched([]), migrated);
    const around = Layer.provideMerge(applied, provider);
    await (await started({ services, layer: around })).stop();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await (await started({ services, layer: around })).stop();
      expect(warn).not.toHaveBeenCalled();
      await started({ services, layer: Layer.merge(applied, provider) });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.join()).toMatch(
        /HOOK_SECRET.*provide it around the whole of it/,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("does not check in TestApp", async () => {
    const { services, migrated, tables } = setup();
    await Effect.runPromise(
      Effect.provide(
        Effect.void,
        TestApp.layer({ ...quiet, services, layer: migrated }),
      ),
    );
    expect(tables()).toContain("notes");
  });
});

describe("a database whose address is a Config", () => {
  const withFile = async (
    use: (file: string, tables: () => string[]) => Promise<void>,
  ) => {
    const dir = mkdtempSync(join(tmpdir(), "brick-config-"));
    const file = join(dir, "app.db");
    try {
      await use(file, () => {
        const db = new Database(file, { create: true });
        const rows = db
          .query("select name from sqlite_master where type = 'table'")
          .all() as { name: string }[];
        db.close();
        return rows.map(({ name }) => name);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const make = () => {
    const database = Brick.Database("main", {
      sqlite: Config.String("CONFIG_TEST_FILE"),
      tables: { notes },
    });
    const migrated = Layer.effectDiscard(Brick.syncSchema(database)).pipe(
      Layer.provide(database.layer),
    );
    return { services: [Brick.Service("notes", { database })], migrated };
  };

  it("opens it with the provider in the app's layer", () =>
    withFile(async (file, tables) => {
      const { services } = make();
      const app = await started({
        services,
        layer: env({ CONFIG_TEST_FILE: file }),
      });
      await app.stop();
      expect(tables()).toEqual([]);
    }));

  it("shares it with a layer inside that provider", () =>
    withFile(async (file, tables) => {
      const { services, migrated } = make();
      await started({
        services,
        layer: Layer.provideMerge(migrated, env({ CONFIG_TEST_FILE: file })),
      });
      expect(tables()).toEqual(["notes"]);
    }));

  it("refuses to start when a layer beside the provider opened it with another", () =>
    withFile(async (file) => {
      const { services, migrated } = make();
      const around = env({ CONFIG_TEST_FILE: join(file, "..", "other.db") });
      const { message } = await refused({
        services,
        // As when the environment has a value too: the migration went to that one.
        layer: Layer.merge(
          Layer.provide(migrated, around),
          env({ CONFIG_TEST_FILE: file }),
        ),
      });
      expect(message).toStartWith(
        "Brick: CONFIG_TEST_FILE was read before the app's ConfigProvider was in place. A ConfigProvider in the app's `layer` has to be provided around the whole of it",
      );
    }));
});

it("keeps a broker without its address in this process, and says so", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const app = track(
    Brick.App({
      ...quiet,
      services: [],
      sockets: {
        broker: redisBroker({ url: Config.Redacted("NO_BROKER") }),
      },
    }),
  );
  await app.runPromise(Effect.void);
  expect(warn.mock.calls.flat().join(" ")).toContain(
    "Missing required config: NO_BROKER",
  );
  warn.mockRestore();
});

it("names what a Config reads, as far as it can be known without a value", () => {
  expect(configNames(Config.String("A"))).toEqual(["A"]);
  expect(configNames(Config.String("url").pipe(Config.nested("db")))).toEqual([
    "db_url",
  ]);
  expect(
    configNames(Config.all([Config.String("A"), Config.Int("B")])),
  ).toEqual(["A", "B"]);
  expect(
    configNames(
      Config.String("A").pipe(Config.orElse(() => Config.String("B"))),
    ),
  ).toEqual(["A", "B"]);
  expect(configNames(Config.succeed(1))).toEqual([]);
  expect(
    configNames(
      Config.String("A").pipe(Config.flatMap((a) => Config.String(a))),
    ),
  ).toEqual(["A"]);
});
