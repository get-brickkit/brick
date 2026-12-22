import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Schema } from "effect";
import { writesNeedAdminKey } from "../../../../admin";
import { scheduling } from "../../scheduling.service";
import { hosts } from "../host/host.table";
import { eventTypes } from "./event-type.table";

const Minutes = Schema.Int.check(
  Schema.isBetween({ minimum: 5, maximum: 480 }),
);

export const eventType = Brick.crud(scheduling, {
  name: "eventType",
  table: eventTypes,
  access: { guard: writesNeedAdminKey },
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
  hooks: {
    beforeCreate: function* ({ data, tx }) {
      const found: { id: string }[] = yield* tx
        .select({ id: hosts.id })
        .from(hosts)
        .where(eq(hosts.id, String(data.hostId)))
        .limit(1);
      if (found.length === 0)
        return yield* new Brick.NotFound({ message: "No such host" });
    },
  },
});
