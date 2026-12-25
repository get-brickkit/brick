import * as Brick from "@brickkit/core";
import "./jobs";
import { Migrated, notesService } from "./notes";

// Give the app somewhere to count calls: storage.
export default Brick.App({
  title: "Notes API",
  description: "Notes for signed-in users, with events and a scheduled purge.",
  services: [notesService],
  layer: Migrated,
});
