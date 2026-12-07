import { Context, Effect, Layer, Schema } from "effect";

export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /** Delivery is at least once, so the provider dedupes on this key. */
  readonly idempotencyKey: string;
}

export class EmailUnavailable extends Schema.TaggedError<EmailUnavailable>()(
  "EmailUnavailable",
  { message: Schema.String },
) {}

export class Email extends Context.Service<
  Email,
  {
    readonly send: (
      message: EmailMessage,
    ) => Effect.Effect<void, EmailUnavailable>;
  }
>()("billing/Email") {}

export const ConsoleEmail = Layer.succeed(Email)({
  send: (message) =>
    Effect.log(`email to ${message.to}: ${message.subject}\n${message.text}`),
});
