import * as Brick from "@brickkit/core";
import { MailerLive } from "./mailer";
import { notesService } from "./notes";

export default Brick.App({ services: [notesService], layer: MailerLive });
