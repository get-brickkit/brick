import * as Brick from "@brickkit/core";
import "./jobs";
import { Migrated, notesService } from "./notes";

export default Brick.App({
  title: "Notes API",
  description: "Notes for signed-in users, with events and a scheduled purge.",
  services: [notesService],
  storage: Brick.Storage({ driver: Brick.memory() }),
  layer: Migrated,
});
