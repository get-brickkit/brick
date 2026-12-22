import { Config } from "effect";

// Every environment variable of the app. Give each one to the Brick option that needs
// it, or list it in the `config` of the service that reads it as `ctx.config`. The app
// then checks them all when it starts.
export const databasePath = Config.String("DATABASE_PATH").pipe(
  Config.withDefault("app.db"),
);
