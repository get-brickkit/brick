import * as Brick from "@brickkit/core";
import { Migrated, notesService } from "./notes";

// Import the file that declares the listener.
export default Brick.App({ services: [notesService], layer: Migrated });
