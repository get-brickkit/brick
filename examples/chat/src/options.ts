import * as Brick from "@brickkit/core";
import "../_brick/services.gen";
import { chat } from "./services/chat/chat.service";
import { broadcastMessage } from "./services/chat/listeners/broadcast-message.listener";
import { pruneMessages } from "./services/chat/schedules/prune-messages.schedule";

export const options = {
  services: [chat],
  storage: Brick.Storage({ driver: Brick.memory() }),
  events: { listeners: [broadcastMessage], schedules: [pruneMessages] },
} satisfies Brick.AppOptions;
