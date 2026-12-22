import { Config, Schema } from "effect";

export const databaseFile = Config.String("CHAT_DATABASE").pipe(
  Config.withDefault(".data/chat.sqlite"),
);

export const retentionDays = Config.schema(
  Schema.Int.check(Schema.isGreaterThan(0)),
  "CHAT_RETENTION_DAYS",
).pipe(Config.withDefault(30));
