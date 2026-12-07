import { Schema } from "effect";

export class RoomNotFound extends Schema.TaggedError<RoomNotFound>()(
  "RoomNotFound",
  { message: Schema.String, roomId: Schema.String },
  { httpApiStatus: 404 },
) {}
