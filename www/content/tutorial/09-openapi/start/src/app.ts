import * as Brick from "@brickkit/core";
import { purgeOldNotes, recordActivity } from "./jobs";
import { Migrated, notesService } from "./notes";

// Give the document a title and a description here.
export default Brick.App({
  services: [notesService],
  layer: Migrated,
  events: { listeners: [recordActivity], schedules: [purgeOldNotes] },
});
