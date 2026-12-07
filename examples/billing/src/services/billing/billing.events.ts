import { Schema } from "effect";

export const billingEvents = {
  paymentFailed: Schema.Struct({
    customerId: Schema.String,
    invoiceId: Schema.String,
  }),
};
