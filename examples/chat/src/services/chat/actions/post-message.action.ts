import { emitEvent, runInTransaction } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Clock, Effect, Schema } from "effect";
import { chat } from "../chat.service";
import { allowChatter, Chatter } from "../chatter";
import { RoomNotFound } from "../errors";
import { Message, MessageText } from "../message";
import { RoomId } from "../room-id";
import { rooms } from "../resources/room/rooms.table";
import { messages } from "../tables/messages.table";

export const postMessage = chat.action({
  name: "postMessage",
  emits: ["chat.messagePosted"],
  input: Schema.Struct({ roomId: RoomId, text: MessageText }),
  rateLimit: { per: "actor", max: 20, windowMs: 10_000 },
  output: Message,
  errors: [RoomNotFound],
  guard: () => allowChatter,
  execute: function* ({ input, ctx }) {
    const { nickname } = yield* Chatter;
    const [room] = yield* ctx.db
      .select({ id: rooms.id })
      .from(rooms)
      .where(eq(rooms.id, input.roomId));
    if (!room)
      return yield* new RoomNotFound({
        message: "No such room",
        roomId: input.roomId,
      });
    const postedAt = yield* Clock.currentTimeMillis;
    return yield* runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const [message] = yield* tx
          .insert(messages)
          .values({
            roomId: input.roomId,
            author: nickname,
            text: input.text,
            postedAt,
          })
          .returning();
        yield* emitEvent(chat.events.messagePosted, message);
        return message;
      }),
    );
  },
});
