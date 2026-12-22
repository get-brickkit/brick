import { describe, expect, it } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import { Worker } from "../src/cloudflare";
import { checkCache } from "../src/cloudflare/worker";

let names = 0;
const deploy = (
  define: (service: Brick.Service<string, any, any>) => void,
  more: object = {},
  options: object = {},
) => {
  const service = Brick.Service(`worker_${++names}`, options);
  define(service as never);
  const app = Brick.App({ services: [service] });
  return () => Worker("Test", { main: import.meta.url, app, ...more });
};

describe("a Worker refuses at deploy", () => {
  it("a schedule that no Cron Trigger can fire, by name", () => {
    const database = Brick.Database("schedules", {
      engine: "postgres",
      tables: { schedules: Brick.scheduleTable("postgres") },
    });
    expect(
      deploy(
        (service) =>
          service.schedule({
            name: "too-often",
            every: "10s",
            run: () => Effect.void,
          }),
        {},
        { database },
      ),
    ).toThrow("the schedule 'too-often' cannot be a Cloudflare Cron Trigger");
  });

  it("a database with a connection of its own, by name", () => {
    const database = Brick.Database("local", {
      sqlite: ":memory:",
      tables: {},
    });
    expect(deploy(() => {}, {}, { database })).toThrow('the database "local"');
  });

  it("a recoverAfter that a queue cannot wait", () => {
    for (const recoverAfter of ["0 seconds", "13 hours"])
      expect(deploy(() => {}, { recoverAfter })).toThrow("recoverAfter");
    expect(deploy(() => {}, { recoverAfter: "12 hours" })).not.toThrow();
  });

  it("a Hyperdrive connection that caches reads, by name", () => {
    const origin = {} as never;
    for (const props of [{ origin }, { origin, caching: { maxAge: 5 } }])
      expect(() => checkCache("shop", props)).toThrow(
        'the database "shop" caches reads',
      );
    checkCache("shop", { origin, caching: { disabled: true } });
    // One that another stack or the dashboard made says nothing about its cache.
    for (const { Props } of [
      Cloudflare.Hyperdrive.Connection.lookup({ name: "shared" }),
      Effect.runSync(Cloudflare.Hyperdrive.Connection.ref("ShopDb")),
    ])
      checkCache("shop", Props);
  });
});
