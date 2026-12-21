import * as Brick from "@brickkit/core";
import { Migrated, notesService } from "./notes";

export default Brick.App({ services: [notesService], layer: Migrated });
