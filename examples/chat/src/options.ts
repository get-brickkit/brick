import { type BrickOptions, syncSchema } from "@brickkit/core";
import { Layer } from "effect";
import "../_brick/services.gen";
import { chat, database } from "./services/chat/chat.service";
import { broadcastMessage } from "./services/chat/listeners/broadcast-message.listener";
import { pruneMessages } from "./services/chat/schedules/prune-messages.schedule";

const migrated = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

export const options = {
  services: [chat],
  layer: migrated,
  events: { listeners: [broadcastMessage], schedules: [pruneMessages] },
} satisfies BrickOptions;
