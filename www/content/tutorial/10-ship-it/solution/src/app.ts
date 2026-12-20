import { brick, defineStorage, memory } from "@brickkit/core";
import { purgeOldNotes, recordActivity } from "./jobs";
import { Migrated, notesService } from "./notes";

export default brick({
  title: "Notes API",
  description: "Notes for signed-in users, with events and a nightly purge.",
  services: [notesService],
  storage: defineStorage({ driver: memory() }),
  layer: Migrated,
  events: { listeners: [recordActivity], schedules: [purgeOldNotes] },
});
