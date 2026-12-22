import { Config } from "effect";

export const databasePath = Config.String("DATABASE_PATH").pipe(
  Config.withDefault("app.db"),
);
