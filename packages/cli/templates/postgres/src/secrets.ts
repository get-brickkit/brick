import { Config } from "effect";

// Every environment variable of the app. A service lists the ones it reads in its
// `config`, and the app checks them all when it starts.
export const databaseUrl = Config.Redacted("DATABASE_URL");
