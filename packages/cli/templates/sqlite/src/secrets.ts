import { defineSecret } from "@brickkit/core";

// The only place that reads the environment. The app checks every secret at startup.
export const databasePath = defineSecret("DATABASE_PATH").default("app.db");
