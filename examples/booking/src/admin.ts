import { createHash, timingSafeEqual } from "node:crypto";
import * as Brick from "@brickkit/core";
import { Context, Effect, Redacted } from "effect";
import { adminKey } from "./secrets";

export class Caller extends Context.Service<
  Caller,
  { readonly admin: boolean }
>()("booking/Caller") {}

const digest = (text: string) => createHash("sha256").update(text).digest();

/** Resolves who is calling: an admin when `x-admin-key` holds the key from `ADMIN_KEY`. */
export const AdminKey = Brick.Middleware({
  provides: Caller,
  resolve: ({ request }) =>
    Effect.gen(function* () {
      // The service lists the key in its `config`, so the app has checked it.
      const key = Redacted.value(yield* Effect.orDie(adminKey));
      const given = request.headers.get("x-admin-key");
      return {
        admin: given !== null && timingSafeEqual(digest(given), digest(key)),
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
    return yield* new Brick.Unauthorized({
      message: "Send the admin key in the x-admin-key header",
    });
};
