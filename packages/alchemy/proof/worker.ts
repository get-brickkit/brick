import * as Cloudflare from "@alchemy.run/cloudflare";
import * as BrickCloudflare from "@brickkit/alchemy/cloudflare";
import { Effect, Layer, Redacted } from "effect";
import { app, Flood, Mailer } from "./src/app";

const on = (database: string) => ({
  scheme: "postgres" as const,
  host: "127.0.0.1",
  port: 55444,
  user: "postgres",
  password: Redacted.make("brick"),
  database,
  sslmode: "disable" as const,
});
const ShopHyperdrive = Cloudflare.Hyperdrive.Connection("ShopDb", {
  origin: on("shop"),
  // The first start of the proof checks that a connection with a cache is refused.
  caching: { disabled: process.env.HYPERDRIVE_CACHE !== "on" },
  dev: on("shop"),
});
const LedgerHyperdrive = Cloudflare.Hyperdrive.Connection("LedgerDb", {
  origin: on("ledger"),
  caching: { disabled: true },
  dev: on("ledger"),
});
const MailerLive = Layer.succeed(Mailer)({ send: () => Effect.void });
interface Batch {
  readonly queue: string;
  readonly messages: readonly object[];
}
const FloodLive = Layer.succeed(Flood)({
  deliver: (queue, batches) =>
    Effect.promise(async () => {
      const { exports } = (await import("cloudflare:workers" as string)) as {
        exports: { default: { queue(batch: Batch): Promise<void> } };
      };
      await Promise.all(
        Array.from({ length: batches }, (_, n) =>
          exports.default.queue({
            queue,
            messages: [
              {
                id: `flood-${n}`,
                timestamp: new Date(),
                attempts: 1,
                body: { reason: "now" },
                ack: () => {},
                retry: () => {},
              },
            ],
          }),
        ),
      );
      return batches;
    }),
});

export default BrickCloudflare.Worker("Shop", {
  main: import.meta.url,
  app,
  databases: { shop: ShopHyperdrive, ledger: LedgerHyperdrive },
  layer: Layer.merge(MailerLive, FloodLive),
  recoverAfter: "3 seconds",
});
