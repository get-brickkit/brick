import { Schema } from "effect";
import { RoomId } from "./room-id";

export const MAX_MESSAGE_LENGTH = 500;

export const MessageText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_MESSAGE_LENGTH),
  Schema.isTrimmed(),
);

export const Message = Schema.Struct({
  id: Schema.Int,
  roomId: RoomId,
  author: Schema.String,
  text: Schema.String,
  postedAt: Schema.Int,
});
