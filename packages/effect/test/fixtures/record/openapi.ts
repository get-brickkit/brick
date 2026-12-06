// Part of the recording script: deleted with it when classic core is.
import {
  defineDatabase as coreDatabase,
  defineService as coreService,
  generateOpenApiSpec as coreOpenApi,
  integer as coreInteger,
  resetGlobalRegistry,
  sqliteTable as coreSqliteTable,
  text as coreText,
} from "@brickkit/core";
import { crud as coreCrud } from "@brickkit/crud";
import { grouping } from "../../openapi-grouping";

export const scenarios: Record<string, (...args: any[]) => unknown> = {
  "openapi-parity/grouping": () => {
    resetGlobalRegistry();
    const table = coreSqliteTable("articles", {
      id: coreInteger("id").primaryKey({ autoIncrement: true }),
      name: coreText("name").notNull(),
    });
    const classic = coreService("shop", {
      database: coreDatabase({ tables: [table] }),
    });
    const article = classic.resource({ name: "article", table, id: table.id });
    article.use(
      coreCrud({ access: "public", fields: { id: { read: true } } } as any),
    );
    article.action({
      name: "archive",
      record: true,
      access: "public",
      execute: () => null,
    } as any);
    classic.action({ name: "ping", method: "GET", execute: () => "pong" });
    // Another service, to see each group stay after its own service's tag.
    const classicOther = coreService("other");
    classicOther.action({ name: "ping", execute: () => "pong" });
    return grouping(coreOpenApi({ services: [classic, classicOther] }));
  },
};
