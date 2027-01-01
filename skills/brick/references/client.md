# The typed client

Docs: `https://www.brickkit.dev/docs/client.md`, `/docs/client/generate-the-contract.md`, `/docs/client/calls-and-errors.md`, `/docs/client/tanstack-query.md`

`brick gen client src/app.ts` writes `_brick/contract.ts`, with types and routes only:

```ts title="_brick/contract.ts"
import type { BrickClientAction } from "@brickkit/core/client";

export type AppContract = {
  orders: {
    ship: BrickClientAction<
      { id: string },
      { status: string },
      { ALREADY_SHIPPED: { message: string; status: 409 } }
    >;
  };
};
export declare const contract: AppContract;
```

```ts title="web/src/api.ts"
import {
  ActionExecutionError,
  createBrickClient,
  ValidationError,
} from "@brickkit/core/client";
import { contract } from "../../_brick/contract";

const api = createBrickClient({
  baseUrl: "http://localhost:4000",
  contract,
  headers: () => ({ authorization: `Bearer ${localStorage.token}` }),
});

try {
  const { status } = await api.orders.ship({ id: "o1" });
  console.log(status);
} catch (error) {
  if (error instanceof ActionExecutionError && error.code === "ALREADY_SHIPPED")
    console.log("Nothing to do");
  else if (error instanceof ValidationError) console.log(error.errors);
  else throw error;
}
```

## The contract

- Generate it with `brick gen client`, or with the Vite plugin `brickClient` from `@brickkit/cli/vite`. Generate it again after each change to an action.
- Browser code imports `@brickkit/core/client`, `@brickkit/core/tanstack-query` and the contract. Both entry points are safe to bundle. Never import a server module there.

## Calls

- A service action is `api.orders.getSummary()`. CRUD is `api.orders.order.list()`. A socket is `api.orders.live.connect()`: see `sockets.md`.
- An action with no input, or with only optional fields, is called with no argument. So `Parameters<typeof api.x.y>[0]` is `Input | undefined`. Index it as `NonNullable<Parameters<typeof api.x.y>[0]>["field"]`.
- `headers` may be a function that runs before each call. It does not reach sockets. A header of one call replaces the client's, in any letter case.
- A call rejects before it is sent when a path parameter is missing, is empty, or cannot be one segment of a URL.
- The client does not retry.

## Errors

- A failed call rejects with `ActionExecutionError` (a declared or standard `code`), `ValidationError`, `BrickServerError` or `BrickTransportError`. `@brickkit/core/client` exports all four for `instanceof`.
- The client's `ValidationError` is not the server's one from `@brickkit/core`.
