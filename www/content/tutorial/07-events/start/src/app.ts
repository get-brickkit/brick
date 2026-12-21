import * as Brick from "@brickkit/core";
import { Migrated, notesService } from "./notes";

// Give the app its listeners.
export default Brick.App({ services: [notesService], layer: Migrated });
