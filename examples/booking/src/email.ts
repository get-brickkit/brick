import { Context, Effect, Layer, Schema } from "effect";

export interface Message {
  readonly to: string;
  readonly subject: string;
}

export class EmailUnavailable extends Schema.TaggedError<EmailUnavailable>()(
  "EmailUnavailable",
  { message: Schema.String },
) {}

export class Email extends Context.Service<
  Email,
  {
    readonly send: (message: Message) => Effect.Effect<void, EmailUnavailable>;
  }
>()("booking/Email") {}

export const consoleEmail = Layer.succeed(Email)({
  send: ({ to, subject }) => Effect.log(`Email to ${to}: ${subject}`),
});
