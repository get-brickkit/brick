import { brick } from "@brickkit/core";
import { MailerLive } from "./mailer";
import { notesService } from "./notes";

export default brick({ services: [notesService], layer: MailerLive });
