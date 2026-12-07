import { defineSecret } from "@brickkit/core";

export const databaseFile = defineSecret("DATABASE_FILE").default(
  ".data/booking.sqlite",
);
