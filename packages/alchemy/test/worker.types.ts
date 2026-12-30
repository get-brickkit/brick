// Compile-time checks for `Worker`: `bun run typecheck` fails when one regresses.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Brick from "@brickkit/core";
import { files } from "@brickkit/files";
import { Context, Effect, Layer } from "effect";
import { WorkflowEngine } from "effect/workflow";
import * as BrickCloudflare from "../src/cloudflare";

class Mailer extends Context.Service<Mailer, { id: string }>()(
  "types/alchemy/Mailer",
) {}
class Billing extends Context.Service<Billing, { id: string }>()(
  "types/alchemy/Billing",
) {}
const MailerLive = Layer.succeed(Mailer)({ id: "m" });
const BillingLive = Layer.succeed(Billing)({ id: "b" });

const shopDb = Brick.Database("shop", { engine: "postgres", tables: {} });
const ledgerDb = Brick.Database("ledger", { engine: "postgres", tables: {} });
const receipts = files("receipts");
const orders = Brick.Service("orders", {
  database: shopDb,
  uses: [Mailer, Billing, receipts],
});
const billing = Brick.Service("billing", { database: ledgerDb });
const app = Brick.App({ services: [orders, billing] });

declare const shop: Effect.Effect<Cloudflare.Hyperdrive.Connection>;
declare const bucket: Effect.Effect<Cloudflare.R2.Bucket>;
const main = import.meta.url;
const databases = { shop, ledger: shop };
const layer = Layer.merge(MailerLive, BillingLive);

void BrickCloudflare.Worker("Shop", { main, app, databases, layer });
void BrickCloudflare.Worker("Shop", {
  main,
  app,
  databases,
  layer,
  files: { receipts: bucket },
  recoverAfter: "5 minutes",
  placement: { region: "aws:us-east-2" },
});

// @ts-expect-error the ledger has no connection
void BrickCloudflare.Worker("Shop", { main, app, databases: { shop }, layer });
void BrickCloudflare.Worker("Shop", {
  main,
  app,
  // @ts-expect-error no database is named leger
  databases: { shop, ledger: shop, leger: shop },
  layer,
});
void BrickCloudflare.Worker("Shop", {
  main,
  app,
  databases,
  // @ts-expect-error the layer does not provide Billing
  layer: MailerLive,
});
// @ts-expect-error nothing provides Mailer and Billing
void BrickCloudflare.Worker("Shop", { main, app, databases });
void BrickCloudflare.Worker("Shop", {
  main,
  app,
  databases,
  layer,
  // @ts-expect-error no files are named reciepts
  files: { reciepts: bucket },
});

// An app that needs nothing takes nothing.
const plain = Brick.App({ services: [Brick.Service("plain")] });
void BrickCloudflare.Worker("Plain", { main, app: plain });
void BrickCloudflare.Worker("Plain", {
  main,
  app: plain,
  // @ts-expect-error it has no database
  databases: { shop },
});
// An app with a layer of its own still needs its databases placed.
const own = Brick.App({ services: [orders, billing], layer });
void BrickCloudflare.Worker("Own", { main, app: own, databases });
// @ts-expect-error the ledger has no connection
void BrickCloudflare.Worker("Own", { main, app: own, databases: { shop } });
// The workflow engine is this package's to provide.
const durable = Brick.Service("durable", {
  database: shopDb,
  uses: [WorkflowEngine.WorkflowEngine],
});
void BrickCloudflare.Worker("Durable", {
  main,
  app: Brick.App({ services: [durable] }),
  databases: { shop },
});
