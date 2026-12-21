import * as Brick from "@brickkit/core";
import "./jobs";
import { Migrated, notesService } from "./notes";

// Add the schedule to events.
export default Brick.App({
  services: [notesService],
  layer: Migrated,
});
