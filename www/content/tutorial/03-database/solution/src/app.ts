import { brick } from "@brickkit/core";
import { Migrated, notesService } from "./notes";

export default brick({ services: [notesService], layer: Migrated });
