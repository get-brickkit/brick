import { brick } from "@brickkit/core";
import { recordActivity } from "./jobs";
import { Migrated, notesService } from "./notes";

export default brick({
  services: [notesService],
  layer: Migrated,
  events: { listeners: [recordActivity] },
});
