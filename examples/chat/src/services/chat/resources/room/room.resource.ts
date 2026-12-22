import * as Brick from "@brickkit/core";
import { Schema } from "effect";
import { chat } from "../../chat.service";
import { allowChatter } from "../../chatter";
import { rooms } from "./rooms.table";

const RoomName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(40),
  Schema.isTrimmed(),
);

export const room = Brick.crud(chat, {
  name: "room",
  table: rooms,
  access: { guard: () => allowChatter },
  operations: { update: false, delete: false },
  fields: {
    id: { read: true },
    name: { read: true, create: true, schema: RoomName },
    createdAt: { read: true, sort: true },
  },
});
