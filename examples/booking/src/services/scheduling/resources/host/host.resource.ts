import { crud } from "@brickkit/core";
import { scheduling } from "../../scheduling.service";
import { hosts } from "./host.table";

export const host = crud(scheduling, {
  name: "host",
  table: hosts,
  access: "public",
  operations: { delete: false },
  fields: {
    id: { read: true },
    name: { read: true, create: true, update: true },
    email: { read: true, create: true, update: true },
  },
});
