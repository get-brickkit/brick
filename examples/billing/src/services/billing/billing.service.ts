import * as Brick from "@brickkit/core";
import { Layer } from "effect";
import { Authenticated } from "../../auth";
import { Email } from "../../email";
import { databasePath } from "../../secrets";
import { billingEvents } from "./billing.events";
import { outbox } from "./tables/outbox.table";
import { subscriptions } from "./tables/subscriptions.table";

export const database = Brick.Database("billing", {
  sqlite: databasePath.require(),
  tables: { subscriptions, outbox },
});

export const Migrated = Layer.effectDiscard(Brick.syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

export const billing = Brick.Service("billing", {
  database,
  events: billingEvents,
  middleware: [Authenticated],
  uses: [Email],
});
