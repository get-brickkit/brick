import { Schema } from "effect";

export const RoomId = Schema.String.check(Schema.isUUID());
