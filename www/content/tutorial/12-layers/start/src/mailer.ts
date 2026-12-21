import { Context, Effect } from "effect";

export class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string, text: string) => Effect.Effect<void> }
>()("notes/Mailer") {}

// Build MailerLive here: Layer.succeed(Mailer)({ send }), where send logs the mail with Effect.log.
