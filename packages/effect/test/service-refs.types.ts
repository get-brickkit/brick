// Type-level tests for useService typed from the generated contract. Checked by tsc (`bun run typecheck`), not run.
import { Effect, Schema } from "effect";
import { defineService, useService, type BrickError } from "../src";

/** What `_brick/contract.ts` writes for an action: `BrickClientAction<Input, Output, Errors>`. */
interface ContractAction<I, O> {
  kind: "action";
  name: string;
  serviceName: string;
  config: { path: string; method: "POST" };
  readonly __types?: { input: I; output: O; errors: {} };
}
interface ContractSocket {
  kind: "socket";
  name: string;
}

interface Contract {
  contract_billing: {
    charge: ContractAction<{ cents: number }, { receipt: string }>;
    ping: ContractAction<undefined, string>;
    invoice: { close: ContractAction<{ id: string }, { id: string }> };
    live: ContractSocket;
  };
}

declare module "../src/rpc" {
  interface BrickServices extends Contract {}
}

const billing = defineService("contract_billing");
const client = useService(billing, { from: "orders" });

// Typed from the service's name: no actions are named.
const receipt: Effect.Effect<{ receipt: string }, BrickError | Error> =
  client.charge({ cents: 5 });
void receipt;
void client.charge({ cents: 5 }, { caller: "x" });
void client.ping();
void client.invoice.close({ id: "i1" });
// @ts-expect-error: cents is a number
void client.charge({ cents: "5" });
// @ts-expect-error: no such action
void client.refund({});
// @ts-expect-error: a socket is not callable in-process
void client.live;
// @ts-expect-error: a nested action takes its input
void client.invoice.close();

// A service the contract does not describe stays untyped.
const other = defineService("contract_unlisted");
void useService(other).anything({ goes: true });

// Naming the actions still works, with or without the contract.
const charge = billing.action({
  name: "charge",
  input: Schema.Struct({ cents: Schema.Number }),
  output: Schema.Struct({ receipt: Schema.String }),
  execute: () => Effect.succeed({ receipt: "r" }),
});
const named = useService<{ charge: typeof charge }>(billing);
void named.charge({ cents: 1 });
// @ts-expect-error: cents is a number
void named.charge({ cents: "1" });
