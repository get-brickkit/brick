import { Context, Effect, Layer } from "effect";

export class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string, text: string) => Effect.Effect<void> }
>()("notes/Mailer") {}

export const MailerLive = Layer.succeed(Mailer)({
  send: (to, text) => Effect.log(`mail to ${to}: ${text}`),
});
