import { Effect } from "effect";
import { brick, defineListener, defineService } from "@brickkit/core";
import { eventsDatabase } from "./events-factory";

// An app that only records events, with one delivery seeded as dead.
const { database, seedPending } = eventsDatabase();
export const seedDead = () =>
  seedPending(
    {
      id: "evt_dead",
      listener: "collector",
      name: "note.create",
      payload: {},
    },
    "dead",
  );

export default brick({
  services: [defineService("events_dead_cli", { database })],
  events: {
    listeners: [
      defineListener({
        name: "collector",
        on: "note.create",
        run: () => Effect.void,
      }),
    ],
    dispatch: false,
  },
  requestLogging: false,
  docs: false,
});
