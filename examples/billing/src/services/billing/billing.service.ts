import { defineDatabase, defineService, syncSchema } from "@brickkit/core";
import { Layer } from "effect";
import { Authenticated } from "../../auth";
import { databasePath } from "../../secrets";
import { billingEvents } from "./billing.events";
import { outbox } from "./tables/outbox.table";
import { subscriptions } from "./tables/subscriptions.table";

export const database = defineDatabase({
  sqlite: databasePath.require(),
  tables: { subscriptions, outbox },
});

export const Migrated = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

export const billing = defineService("billing", {
  database,
  events: billingEvents,
  middleware: [Authenticated],
});
