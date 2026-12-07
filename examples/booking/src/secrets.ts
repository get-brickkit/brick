import { defineSecret } from "@brickkit/core";

export const databaseFile = defineSecret("DATABASE_FILE").default(
  ".data/booking.sqlite",
);

export const adminKey = defineSecret("ADMIN_KEY");
