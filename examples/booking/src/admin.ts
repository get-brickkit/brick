import { createHash, timingSafeEqual } from "node:crypto";
import { defineMiddleware, Unauthorized } from "@brickkit/core";
import { Context, Effect } from "effect";
import { adminKey } from "./secrets";

export class Caller extends Context.Service<
  Caller,
  { readonly admin: boolean }
>()("booking/Caller") {}

const digest = (text: string) => createHash("sha256").update(text).digest();

/** Resolves who is calling: an admin when `x-admin-key` holds the key from `ADMIN_KEY`. */
export const AdminKey = defineMiddleware({
  provides: Caller,
  resolve: ({ request }) =>
    Effect.sync(() => {
      const given = request.headers.get("x-admin-key");
      return {
        admin:
          given !== null &&
          timingSafeEqual(digest(given), digest(adminKey.require())),
      };
    }),
});

/** A CRUD guard that lets anyone read and asks the admin key for every write. */
export const writesNeedAdminKey = function* ({
  operation,
}: {
  operation: string;
}) {
  if (operation === "list" || operation === "get") return;
  const caller = yield* Caller;
  if (!caller.admin)
    return yield* new Unauthorized({
      message: "Send the admin key in the x-admin-key header",
    });
};
