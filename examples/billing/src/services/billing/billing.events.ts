import { Schema } from "effect";

export const billingEvents = {
  paymentFailed: Schema.Struct({
    eventId: Schema.String,
    invoiceId: Schema.String,
    email: Schema.String,
  }),
};
