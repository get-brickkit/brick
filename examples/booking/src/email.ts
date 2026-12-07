import { Context, Effect, Layer } from "effect";

export interface Message {
  readonly to: string;
  readonly subject: string;
}

export class Email extends Context.Service<
  Email,
  { readonly send: (message: Message) => Effect.Effect<void> }
>()("booking/Email") {}

export const consoleEmail = Layer.succeed(Email)({
  send: ({ to, subject }) => Effect.log(`Email to ${to}: ${subject}`),
});
