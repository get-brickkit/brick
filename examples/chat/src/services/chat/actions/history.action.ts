import { and, desc, eq, lt } from "drizzle-orm";
import { Schema } from "effect";
import { chat } from "../chat.service";
import { allowChatter } from "../chatter";
import { RoomNotFound } from "../errors";
import { Message } from "../message";
import { RoomId } from "../room-id";
import { rooms } from "../resources/room/rooms.table";
import { messages } from "../tables/messages.table";

const DEFAULT_LIMIT = 20;

export const history = chat.action({
  name: "history",
  method: "GET",
  input: Schema.Struct({
    roomId: RoomId,
    before: Schema.optional(Schema.NumberFromString.check(Schema.isInt())),
    limit: Schema.optional(
      Schema.NumberFromString.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: 1, maximum: 100 }),
      ),
    ),
  }),
  output: Schema.Struct({
    items: Schema.Array(Message),
    nextBefore: Schema.NullOr(Schema.Int),
  }),
  errors: [RoomNotFound],
  guard: () => allowChatter,
  execute: function* ({ input, ctx }) {
    const [room] = yield* ctx.db
      .select({ id: rooms.id })
      .from(rooms)
      .where(eq(rooms.id, input.roomId));
    if (!room)
      return yield* new RoomNotFound({
        message: "No such room",
        roomId: input.roomId,
      });
    const limit = input.limit ?? DEFAULT_LIMIT;
    const rows = yield* ctx.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.roomId, input.roomId),
          input.before === undefined
            ? undefined
            : lt(messages.id, input.before),
        ),
      )
      .orderBy(desc(messages.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit);
    return {
      items,
      nextBefore: rows.length > limit ? items[items.length - 1].id : null,
    };
  },
});
