import * as Brick from "@brickkit/core";
import { databaseFile, retentionDays } from "../../secrets";
import { chatEvents } from "./chat.events";
import { chatter } from "./chatter";
import { rooms } from "./resources/room/rooms.table";
import { messages } from "./tables/messages.table";
import { outbox } from "./tables/outbox.table";
import { schedules } from "./tables/schedules.table";

export const database = Brick.Database("chat", {
  sqlite: databaseFile,
  tables: { rooms, messages, outbox, schedules },
});

export const chat = Brick.Service("chat", {
  database,
  middleware: [chatter],
  config: { retentionDays },
  events: chatEvents,
});
