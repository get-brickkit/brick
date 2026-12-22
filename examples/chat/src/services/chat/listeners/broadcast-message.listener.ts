import { chat } from "../chat.service";
import { live, roomChannel } from "../sockets/live.socket";

export const broadcastMessage = chat.listener({
  name: "broadcast-message",
  on: chat.events.messagePosted,
  run: ({ payload }) =>
    live.emit(roomChannel(payload.roomId), "message", payload),
});
