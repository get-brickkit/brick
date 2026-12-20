import { brick } from "@brickkit/core";
import { Migrated, notesService } from "./notes";

// Give the app its listeners.
export default brick({ services: [notesService], layer: Migrated });
