import { defineSecret } from "@brickkit/core";

export const databaseFile =
  defineSecret("CHAT_DATABASE").default(".data/chat.sqlite");

export const retentionDays = defineSecret("CHAT_RETENTION_DAYS")
  .default("30")
  .transform(Number)
  .validate((days) => Number.isInteger(days) && days > 0);
