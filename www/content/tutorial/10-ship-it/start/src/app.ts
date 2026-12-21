import * as Brick from "@brickkit/core";
import { purgeOldNotes, recordActivity } from "./jobs";
import { Migrated, notesService } from "./notes";

// Give the app somewhere to count calls: storage.
export default Brick.App({
  title: "Notes API",
  description: "Notes for signed-in users, with events and a nightly purge.",
  services: [notesService],
  layer: Migrated,
  events: { listeners: [recordActivity], schedules: [purgeOldNotes] },
});
