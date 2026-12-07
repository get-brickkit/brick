import { defineDatabase, defineService, syncSchema } from "@brickkit/core";
import { Layer } from "effect";
import { databasePath } from "../../secrets";
import { billingEvents } from "./billing.events";
import { customers } from "./tables/customers.table";
import { outbox } from "./tables/outbox.table";
import { subscriptions } from "./tables/subscriptions.table";

export const database = defineDatabase({
  sqlite: databasePath.require(),
  tables: { customers, subscriptions, outbox },
});

export const Migrated = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

export const billing = defineService("billing", {
  database,
  events: billingEvents,
});
