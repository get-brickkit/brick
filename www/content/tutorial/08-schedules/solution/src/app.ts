import * as Brick from "@brickkit/core";
import "./jobs";
import { Migrated, notesService } from "./notes";

export default Brick.App({
  services: [notesService],
  layer: Migrated,
});
