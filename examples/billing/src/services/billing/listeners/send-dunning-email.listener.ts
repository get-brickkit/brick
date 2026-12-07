import { defineListener } from "@brickkit/core";
import { Email, EmailUnavailable } from "../../../email";
import { billing } from "../billing.service";

export const sendDunningEmail = defineListener({
  name: "send-dunning-email",
  on: billing.events.paymentFailed,
  errors: [EmailUnavailable],
  run: function* ({ payload }) {
    const email = yield* Email;
    yield* email.send({
      to: payload.email,
      subject: "Your payment failed",
      text: `We could not collect payment for invoice ${payload.invoiceId}. Update your payment method to keep your plan.`,
      idempotencyKey: payload.eventId,
    });
  },
});
