import * as Brick from "@brickkit/core";
import "./jobs";
import { Migrated, notesService } from "./notes";

// Give the document a title and a description here.
export default Brick.App({
  services: [notesService],
  layer: Migrated,
});
