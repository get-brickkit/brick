import * as Brick from "@brickkit/core";
import { notesService } from "./notes";

export default Brick.App({ services: [notesService] });
