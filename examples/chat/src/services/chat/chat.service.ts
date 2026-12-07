import { defineDatabase, defineService } from "@brickkit/core";
import { databaseFile } from "../../secrets";
import { chatEvents } from "./chat.events";
import { Participant } from "./chatter";
import { rooms } from "./resources/room/rooms.table";
import { messages } from "./tables/messages.table";
import { outbox } from "./tables/outbox.table";
import { schedules } from "./tables/schedules.table";

export const database = defineDatabase({
  sqlite: databaseFile.require(),
  tables: { rooms, messages, outbox, schedules },
});

export const chat = defineService("chat", {
  database,
  middleware: [Participant],
  events: chatEvents,
});
