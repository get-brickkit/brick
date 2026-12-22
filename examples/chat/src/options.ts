import * as Brick from "@brickkit/core";
import "../_brick/services.gen";
import { chat } from "./services/chat/chat.service";

export const options = {
  services: [chat],
  storage: Brick.Storage({ driver: Brick.memory() }),
} satisfies Brick.AppOptions;
