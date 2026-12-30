import * as Brick from "@brickkit/core";
import { WorkflowEngine } from "@brickkit/workflows";
import { AdminKey } from "../../admin";
import { Email } from "../../email";
import { databaseFile } from "../../secrets";
import { eventTypes } from "./resources/event-type/event-type.table";
import { hosts } from "./resources/host/host.table";
import { schedulingEvents } from "./scheduling.events";
import { auditLines } from "./tables/audit-line.table";
import { bookings } from "./tables/booking.table";
import { outbox } from "./tables/outbox.table";

export const database = Brick.Database("scheduling", {
  sqlite: databaseFile,
  tables: { hosts, eventTypes, bookings, auditLines, outbox },
});

export const scheduling = Brick.Service("scheduling", {
  database,
  middleware: [AdminKey],
  events: schedulingEvents,
  uses: [Email, WorkflowEngine.WorkflowEngine],
});
