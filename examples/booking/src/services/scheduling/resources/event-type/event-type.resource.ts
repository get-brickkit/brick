import { crud } from "@brickkit/core";
import { Schema } from "effect";
import { scheduling } from "../../scheduling.service";
import { eventTypes } from "./event-type.table";

const Minutes = Schema.Int.check(
  Schema.isBetween({ minimum: 5, maximum: 480 }),
);

export const eventType = crud(scheduling, {
  name: "eventType",
  table: eventTypes,
  access: "public",
  operations: { delete: false },
  fields: {
    id: { read: true },
    hostId: { read: true, create: true, filter: ["eq"] },
    title: { read: true, create: true, update: true },
    durationMinutes: {
      read: true,
      create: true,
      update: true,
      schema: Minutes,
    },
  },
});
