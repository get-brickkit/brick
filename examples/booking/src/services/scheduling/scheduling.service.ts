import { defineDatabase, defineService } from "@brickkit/core";
import { AdminKey } from "../../admin";
import { databaseFile } from "../../secrets";
import { eventTypes } from "./resources/event-type/event-type.table";
import { hosts } from "./resources/host/host.table";
import { auditLines } from "./tables/audit-line.table";
import { bookings } from "./tables/booking.table";
import { outbox } from "./tables/outbox.table";

export const database = defineDatabase({
  sqlite: databaseFile.require(),
  tables: { hosts, eventTypes, bookings, auditLines, outbox },
});

export const scheduling = defineService("scheduling", {
  database,
  middleware: [AdminKey],
});
