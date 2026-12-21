import { brick } from "@brickkit/core";
import { notesService } from "./notes";

export default brick({ services: [notesService] });
