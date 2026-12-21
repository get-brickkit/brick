import * as Brick from "@brickkit/core";
import { Context, Effect, Schema } from "effect";

/** Letters, digits, `_` and `-`: it travels as a socket subprotocol token, which allows no space. */
const Nickname = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,32}$/));
const isNickname = Schema.is(Nickname);

const reservedNicknames = new Set(["admin", "system"]);

export class Chatter extends Context.Service<
  Chatter,
  { readonly nickname: string }
>()("chat/Chatter") {}

/** A nickname is a claim, not a credential: swap this for your session lookup. */
export const chatter = Brick.Middleware({
  provides: Chatter,
  resolve: function* ({ request }) {
    const header = request.headers.get("authorization") ?? "";
    const nickname = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!isNickname(nickname))
      return yield* new Brick.Unauthorized({
        message: "Send your nickname as a bearer token",
      });
    return { nickname };
  },
  identity: ({ nickname }) => ({ id: nickname }),
});

export const allowChatter: Effect.Effect<void, Brick.Forbidden, Chatter> =
  Effect.gen(function* () {
    const { nickname } = yield* Chatter;
    if (reservedNicknames.has(nickname.toLowerCase()))
      return yield* new Brick.Forbidden({
        message: `"${nickname}" is reserved`,
      });
  });
