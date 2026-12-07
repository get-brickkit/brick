import { Schema } from "effect";

export const MAX_MESSAGE_LENGTH = 500;

export const MessageText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_MESSAGE_LENGTH),
  Schema.isTrimmed(),
);

export const Message = Schema.Struct({
  id: Schema.Int,
  roomId: Schema.String,
  author: Schema.String,
  text: Schema.String,
  postedAt: Schema.Int,
});
