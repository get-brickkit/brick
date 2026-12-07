import { crud } from "@brickkit/core";
import { writesNeedAdminKey } from "../../../../admin";
import { scheduling } from "../../scheduling.service";
import { hosts } from "./host.table";

export const host = crud(scheduling, {
  name: "host",
  table: hosts,
  access: { guard: writesNeedAdminKey },
  operations: { delete: false },
  fields: {
    id: { read: true },
    name: { read: true, create: true, update: true },
    email: { create: true, update: true },
  },
});
