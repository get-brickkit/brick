// The package beside core: what an app without it carries, what an older app left, and what two copies of it do.
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Config, ConfigProvider, Effect, Schema } from "effect";
import * as Brick from "../../core/src";
import { track } from "../../core/test/helpers";
import { hmacSignature, webhook } from "../src";
import replay from "./fixtures/replay-by-0.21.json";
import { declareElsewhere } from "./fixtures/declare-elsewhere";

// In this folder, so a copy and a bundle resolve core as the tests do.
const dir = mkdtempSync(join(import.meta.dir, ".package-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const silent = { requestLogging: false, docs: false } as const;
const input = Schema.Struct({ id: Schema.String });
const eventId = ({ input }: { input: { readonly id: string } }) =>
  Effect.succeed(input.id);

/** A copy of core's source, and one of this package that is installed on it. */
async function copies() {
  const at = mkdtempSync(join(dir, "copy-"));
  const noConfig = (file: string) => !file.endsWith("tsconfig.json");
  cpSync(join(import.meta.dir, "../../core/src"), join(at, "core"), {
    recursive: true,
    filter: noConfig,
  });
  const src = join(at, "webhooks");
  cpSync(join(import.meta.dir, "../src"), src, {
    recursive: true,
    filter: noConfig,
  });
  for (const name of readdirSync(src))
    writeFileSync(
      join(src, name),
      readFileSync(join(src, name), "utf8")
        .replaceAll('"@brickkit/core/part"', '"../core/part-entry"')
        .replaceAll('"@brickkit/core"', '"../core"'),
    );
  return {
    core: (await import(join(at, "core/index.ts"))) as typeof Brick,
    hooks: (await import(join(src, "index.ts"))) as typeof import("../src"),
  };
}

function deliver(
  app: Pick<Brick.App, "handle">,
  path: string,
  body: string,
  secret = "s",
) {
  return app.handle(
    new Request(`http://app${path}`, {
      method: "POST",
      body,
      headers: {
        "x-signature": createHmac("sha256", secret).update(body).digest("hex"),
      },
    }),
  );
}

async function inputsOf(source: string) {
  const entry = join(dir, "app.ts");
  writeFileSync(entry, source);
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    metafile: true,
    external: ["@effect/sql-*", "drizzle-orm/effect-*"],
  });
  // Relative to the folder the tests run in.
  return Object.keys(built.metafile!.inputs).map((file) => resolve(file));
}

it("is not in the bundle of an app without a webhook", async () => {
  const without = await inputsOf(
    `import * as Brick from "@brickkit/core";
     export default Brick.App({ services: [Brick.Service("a")] });`,
  );
  expect(without.filter((file) => /webhooks\/(src|dist)\//.test(file))).toEqual(
    [],
  );
  expect(without.filter((file) => file.includes("core/src/"))).not.toEqual([]);
  const withThem = await inputsOf(
    `import * as Brick from "@brickkit/core";
     import { webhook } from "@brickkit/webhooks";
     webhook(Brick.Service("a"), { name: "a" } as never);`,
  );
  expect(withThem.filter((file) => file.includes("webhooks/src/"))).not.toEqual(
    [],
  );
  expect(withThem.filter((file) => file.includes("core/dist/"))).toEqual([]);
});

it("does not run again a delivery that 0.21 handled", async () => {
  const driver = Brick.memory();
  for (const [key, value] of Object.entries(replay.rows))
    await driver.put(key, value);
  const ran: string[] = [];
  const service = Brick.Service("hooks", {
    storage: Brick.Storage({ driver }),
  });
  webhook(service, {
    name: "stripe",
    verify: hmacSignature({ secret: replay.secret, header: "x-signature" }),
    input,
    eventId,
    execute: ({ input }) => Effect.sync(() => void ran.push(input.id)),
  });
  const app = track(Brick.App({ services: [service], ...silent }));
  for (const id of ["evt_1", `evt_${"x".repeat(200)}`, "evt_new"]) {
    const answer = await deliver(
      app,
      "/api/hooks/stripe",
      JSON.stringify({ id }),
      replay.secret,
    );
    expect(await answer.json()).toEqual(
      id === "evt_new" ? { ok: true } : { duplicate: true },
    );
  }
  expect(ran).toEqual(["evt_new"]);
});

describe("two copies", () => {
  const hook = {
    input,
    eventId,
    execute: () => Effect.void,
  } as const;

  it("serves a webhook of a package that is installed on another copy of core", async () => {
    const other = await copies();
    expect(other.core.Service).not.toBe(Brick.Service);
    const service = Brick.Service("hooks", {
      storage: Brick.Storage({ driver: Brick.memory() }),
    });
    other.hooks.webhook(service, {
      ...hook,
      name: "paid",
      maxBodyBytes: 100,
      verify: other.hooks.hmacSignature({
        secret: "s",
        header: "x-signature",
      }),
    });
    other.hooks.webhook(service, {
      ...hook,
      name: "tenant",
      verify: other.hooks.hmacSignature({
        secret: () => Effect.fail("down"),
        header: "x-signature",
      }),
    });
    const app = track(Brick.App({ services: [service], ...silent }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const body = JSON.stringify({ id: "1" });
    const statuses = async (path: string, sent: string, secret = "s") =>
      (await deliver(app, path, sent, secret)).status;
    expect(await statuses("/api/hooks/paid", body)).toBe(200);
    expect(await (await deliver(app, "/api/hooks/paid", body)).json()).toEqual({
      duplicate: true,
    });
    expect(await statuses("/api/hooks/paid", body, "wrong")).toBe(401);
    expect(await statuses("/api/hooks/paid", "{")).toBe(400);
    expect(await statuses("/api/hooks/paid", "x".repeat(101))).toBe(413);
    expect(await statuses("/api/hooks/tenant", body)).toBe(503);
    warn.mockRestore();
  });

  it("answers 503 for a lookup of a verifier that another copy of the package made", async () => {
    const other = await copies();
    const service = Brick.Service("hooks");
    webhook(service, {
      ...hook,
      name: "tenant",
      replay: false,
      verify: other.hooks.hmacSignature({
        secret: () => Effect.die(new TypeError("no")),
        header: "x-signature",
      }),
    });
    const app = track(Brick.App({ services: [service], ...silent }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const answer = await deliver(app, "/api/hooks/tenant", `{"id":"1"}`);
    expect(answer.status).toBe(503);
    expect(JSON.stringify(warn.mock.calls)).toContain("secret lookup failed");
    expect(JSON.stringify(warn.mock.calls)).toContain("TypeError");
    warn.mockRestore();
  });

  it("takes a missing secret of the other copy for the app's mistake, and checks it at start", async () => {
    const other = await copies();
    const empty = ConfigProvider.layer(ConfigProvider.fromUnknown({}));
    const verify = () =>
      other.hooks.hmacSignature({
        secret: Config.Redacted("HOOK_SECRET"),
        header: "x-signature",
      });
    for (const declare of [webhook, other.hooks.webhook]) {
      Brick.resetGlobalRegistry();
      const service = Brick.Service("hooks");
      declare(service, {
        ...hook,
        name: "paid",
        replay: false,
        verify: verify(),
      });
      const app = track(
        Brick.App({ services: [service], layer: empty, ...silent }),
      );
      const error = spyOn(console, "error").mockImplementation(() => {});
      await expect(app.start()).rejects.toThrow("HOOK_SECRET");
      const answer = await deliver(app, "/api/hooks/paid", `{"id":"1"}`);
      expect(answer.status).toBe(500);
      error.mockRestore();
    }
  });

  it("answers as its own for a service that another copy of core made", async () => {
    const other = await copies();
    const service = other.core.Service("hooks");
    webhook(service, {
      ...hook,
      name: "paid",
      replay: false,
      maxBodyBytes: 100,
      verify: hmacSignature({ secret: "s", header: "x-signature" }),
    });
    webhook(service, {
      ...hook,
      name: "tenant",
      replay: false,
      verify: hmacSignature({
        secret: () => Effect.fail("down"),
        header: "x-signature",
      }),
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const app = track(Brick.App({ services: [service], ...silent }));
    expect(JSON.stringify(warn.mock.calls)).toContain(
      "Two copies of @brickkit/core",
    );
    const answer = await deliver(app, "/api/hooks/paid", `{"id":"1"}`);
    expect(await answer.json()).toEqual({ ok: true });
    const big = await deliver(app, "/api/hooks/paid", "x".repeat(101));
    expect(big.status).toBe(413);
    const down = await deliver(app, "/api/hooks/tenant", `{"id":"1"}`);
    expect(down.status).toBe(503);
    warn.mockRestore();
  });
});

it("says that a value that is no service cannot have a webhook", () => {
  expect(() =>
    webhook({ name: "orders" } as any, {
      name: "paid",
      verify: () => Effect.succeed(true),
      input,
      replay: false,
      execute: () => Effect.void,
    }),
  ).toThrow(
    'Brick: the webhook "paid" cannot be declared: what it was given is not a service of this release of @brickkit/core.',
  );
});

it("says which package has `service.webhook` now", () => {
  const service = Brick.Service("orders") as any;
  expect(() => service.webhook({ name: "a" })).toThrow(
    'Service "orders": `service.webhook` is gone. Install @brickkit/webhooks (`bun add @brickkit/webhooks`), and declare it with `webhook(service, { name, verify, input, execute })`.',
  );
});

it("goes with a plugin that fails after it declared it", () => {
  const service = Brick.Service("orders");
  const broken = Brick.ServicePlugin({
    name: "broken",
    setup: ({ service }) => {
      webhook(service, {
        name: "paid",
        verify: () => Effect.succeed(true),
        replay: false,
        input,
        execute: () => Effect.void,
      });
      throw new Error("broken");
    },
  });
  expect(() => service.use(broken)).toThrow("broken");
  expect(service.listActions()).toEqual([]);
  // Its name is free again, also for another file.
  expect(() => declareElsewhere(service, "paid")).not.toThrow();
  expect(() =>
    webhook(service, {
      name: "paid",
      verify: () => Effect.succeed(true),
      replay: false,
      input,
      execute: () => Effect.void,
    }),
  ).toThrow("duplicate");
});
