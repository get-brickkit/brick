import { Forbidden } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Schema } from "effect";
import { socket } from "@brickkit/sockets";
import { chat } from "../chat.service";
import { allowChatter, Chatter } from "../chatter";
import { Message } from "../message";
import { RoomId } from "../room-id";
import { rooms } from "../resources/room/rooms.table";

const ROOM_PREFIX = "room:";

export const roomChannel = (roomId: string) => `${ROOM_PREFIX}${roomId}`;

const Typing = Schema.Struct({
  roomId: RoomId,
  nickname: Schema.String,
});

export const live = socket(chat, {
  name: "live",
  input: { typing: Schema.Struct({ roomId: RoomId }) },
  output: { message: Message, typing: Typing },
  guard: () => allowChatter,
  join: function* ({ ctx, room }) {
    if (!room.startsWith(ROOM_PREFIX)) return false;
    const [found] = yield* ctx.db
      .select({ id: rooms.id })
      .from(rooms)
      .where(eq(rooms.id, room.slice(ROOM_PREFIX.length)));
    return found !== undefined;
  },
  handlers: {
    typing: function* ({ input, socket }) {
      if (!socket.rooms.has(roomChannel(input.roomId)))
        return yield* new Forbidden({ message: "Join the room first" });
      const { nickname } = yield* Chatter;
      yield* socket.emit(roomChannel(input.roomId), "typing", {
        roomId: input.roomId,
        nickname,
      });
    },
  },
});
