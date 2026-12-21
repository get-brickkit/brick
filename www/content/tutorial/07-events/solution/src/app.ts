import * as Brick from "@brickkit/core";
import { recordActivity } from "./jobs";
import { Migrated, notesService } from "./notes";

export default Brick.App({
  services: [notesService],
  layer: Migrated,
  events: { listeners: [recordActivity] },
});
