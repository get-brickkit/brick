import { defineListener } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Schema } from "effect";
import { Email } from "../../../email";
import { billing, database } from "../billing.service";
import { customers } from "../tables/customers.table";

class CustomerNotFound extends Schema.TaggedError<CustomerNotFound>()(
  "CustomerNotFound",
  { message: Schema.String },
) {}

export const sendDunningEmail = defineListener({
  name: "send-dunning-email",
  on: billing.events.paymentFailed,
  errors: [CustomerNotFound],
  run: function* ({ payload, deliveryId }) {
    const db = yield* database.Database;
    const email = yield* Email;
    const [customer] = yield* db
      .select({ email: customers.email })
      .from(customers)
      .where(eq(customers.id, payload.customerId));
    if (!customer)
      return yield* new CustomerNotFound({
        message: `Customer ${payload.customerId} is not recorded yet`,
      });
    yield* email.send({
      to: customer.email,
      subject: "Your payment failed",
      text: `We could not collect payment for invoice ${payload.invoiceId}. Update your payment method to keep your plan.`,
      idempotencyKey: deliveryId,
    });
  },
});
