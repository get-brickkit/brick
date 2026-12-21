import * as Brick from "@brickkit/core";
import { purgeOldNotes, recordActivity } from "./jobs";
import { Migrated, notesService } from "./notes";

export default Brick.App({
  title: "Notes API",
  description: "Notes for signed-in users, with events and a nightly purge.",
  services: [notesService],
  storage: Brick.Storage({ driver: Brick.memory() }),
  layer: Migrated,
  events: { listeners: [recordActivity], schedules: [purgeOldNotes] },
});
