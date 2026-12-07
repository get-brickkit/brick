import { defineSecret } from "@brickkit/core";

// The only place that reads the environment. The app checks every secret at startup.
export const databaseUrl = defineSecret("DATABASE_URL").url();
