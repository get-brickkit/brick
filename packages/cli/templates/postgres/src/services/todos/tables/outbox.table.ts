import * as Brick from "@brickkit/core";

// Brick records each event here, in the transaction of the write that caused it.
export const outbox = Brick.outboxTable("postgres");
