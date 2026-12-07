// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { Effect } from "effect";
import { definePlugin, defineService } from "../src";

// A plugin takes no deps: its services come from the app's layer.
export const plain = definePlugin({
  name: "@acme/brick-plain",
  service: ({ service, ...setup }) => {
    // @ts-expect-error the setup has no deps
    void setup.deps;
    service.action({
      name: "plain.run",
      execute: () => Effect.succeed(null),
    });
  },
});

// @ts-expect-error a manifest declares no deps
definePlugin({ name: "@acme/brick-deps", deps: {}, app: () => {} });

const orders = defineService("orders", {});
orders.use(plain());
orders.use(plain({}, { prefix: "p_" }));
// @ts-expect-error installing takes no deps
orders.use(plain({}, { deps: {} }));
