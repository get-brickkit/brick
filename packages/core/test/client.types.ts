import type { App } from "../src";
import { createRequestClient } from "../src/client";
import type {
  BrickClient,
  BrickClientAction,
  InferActionErrorCodes,
  InferActionInput,
} from "../src/client";

/** A contract as `brick gen client` types it. */
type AppContract = {
  page: {
    list: BrickClientAction<{ limit?: number } | undefined, unknown[]>;
    // As `brick gen client` types an input whose fields are all optional.
    search: BrickClientAction<{ q?: string; limit?: number }, unknown[]>;
    create: BrickClientAction<
      { title: string; content: string },
      { id: string; title: string },
      { SLUG_EXISTS: { message: string; status: 409 } }
    >;
  };
  billing: { charge: BrickClientAction<{ amount: number }, { ok: boolean }> };
};

export const listInput: InferActionInput<AppContract["page"]["list"]> = {
  limit: 10,
};
export const code: InferActionErrorCodes<AppContract["page"]["create"]> =
  "SLUG_EXISTS";
// @ts-expect-error only declared codes
export const unknownCode: InferActionErrorCodes<AppContract["page"]["create"]> =
  "NOPE";

export async function typeChecks(api: BrickClient<AppContract>) {
  // An input that may be undefined can be left out.
  await api.page.list();
  // So can an input whose fields are all optional: the server reads it as `{}`.
  await api.page.search();
  // @ts-expect-error q must be a string
  void api.page.search({ q: 1 });
  const created: { id: string; title: string } = await api.page.create({
    title: "Hello",
    content: "World",
  });
  void created;
  // @ts-expect-error title must be a string
  void api.page.create({ title: 123, content: "World" });
  // @ts-expect-error a required input cannot be left out
  void api.page.create();
  // @ts-expect-error amount is required
  void api.billing.charge({});
  // @ts-expect-error unknown namespaces do not exist
  void api.unknownNamespace.action({});
}

declare const page: Request;
declare const contract: AppContract;
declare const ready: App;
declare const needy: App<any, "a service">;

export async function requestClientTypes() {
  const api = createRequestClient({ app: ready, request: page, contract });
  const created: { id: string } = await api.page.create({
    title: "Hello",
    content: "World",
  });
  // @ts-expect-error amount is a number
  void api.billing.charge({ amount: "1" });
  // @ts-expect-error an app that still needs a service has no `fetch`
  createRequestClient({ app: needy, request: page, contract });
  return created;
}
