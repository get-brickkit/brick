import { Config } from "effect";

export const databaseFile = Config.String("DATABASE_FILE").pipe(
  Config.withDefault(".data/booking.sqlite"),
);

export const adminKey = Config.Redacted("ADMIN_KEY");
