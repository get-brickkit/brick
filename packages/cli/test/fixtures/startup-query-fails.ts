import { Effect, Layer } from "effect";
import { brick, defineDatabase, defineService } from "@brickkit/core";
import { sql } from "../../../core/node_modules/drizzle-orm";

// An app whose layer fails at start on a query, as a migration that meets a
// table another process made does. The reason sits two causes down.
const database = defineDatabase({ sqlite: ":memory:", tables: {} });

export default brick({
  services: [defineService("startup_query_fails", { database })],
  requestLogging: false,
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const db: any = yield* database.Database;
      yield* db.run(sql.raw("select * from missing_table"));
    }),
  ),
});
