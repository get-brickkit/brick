import { beforeEach, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import {
  brick,
  defineDatabase,
  defineResourcePlugin,
  defineService,
  generateOpenApiSpec,
  resetGlobalRegistry,
} from "@brickkit/core";
import {
  sqliteTable,
  text,
} from "../../core/node_modules/drizzle-orm/sqlite-core";
import { generateClientContract } from "../src/client-contract";

beforeEach(resetGlobalRegistry);

it("plugin client contract, OpenAPI and IR use public names (issue #27)", async () => {
  const pages = sqliteTable("contract_public_pages", {
    id: text("id").primaryKey(),
  });
  const service = defineService("pages", {
    database: defineDatabase({ tables: { pages }, sqlite: ":memory:" }),
  });
  const resource: any = service
    .resource({ name: "page", table: pages, id: pages.id })
    .use(
      defineResourcePlugin({
        name: "@brickkit/core/crud",
        setup({ routes }) {
          const list = routes.action({
            name: "list",
            method: "POST",
            path: "/query",
            output: Schema.Struct({ items: Schema.Array(Schema.String) }),
            execute: () => Effect.succeed({ items: [] }),
          });
          return { list };
        },
      }),
    );
  expect(resource.list.name).toBe("page.list");

  const app = brick({ services: [service], requestLogging: false });
  try {
    const source = generateClientContract(app);
    const serialized = source.match(
      /export const contract: AppContract = JSON.parse\((.+)\);/,
    )![1]!;
    const contract = JSON.parse(JSON.parse(serialized));
    // Typed client calls api.pages.page.list (public namespace).
    expect(Object.keys(contract.pages.page)).toEqual(["list"]);
    expect(contract.pages.page.list.name).toBe("page.list");
    expect(contract.pages.page.list.plugin).toBe("@brickkit/core/crud");
    expect(contract.pages.page.list.resource).toBe("page");
    const namesInContract = JSON.stringify(
      Object.values(contract.pages.page as Record<string, any>).map(
        (m: any) => m.name,
      ),
    );
    expect(namesInContract).not.toContain("@brickkit/core/crud");

    const spec = generateOpenApiSpec({ services: [service], prefix: "/api" });
    const ops = Object.values(spec.paths).flatMap((p) =>
      Object.values(p as Record<string, unknown>),
    ) as any[];
    expect(ops).toHaveLength(1);
    expect(ops[0].operationId).not.toContain("@brickkit/core/crud");
    expect(ops[0].summary).toBe("pages.page.list");

    expect(app.definition.routes.map((r) => r.action)).toEqual(["page.list"]);

    const exported = app
      .architecture()
      .services.flatMap((s: any) => s.actions.map((a: any) => a.name));
    expect(exported).toEqual(["page.list"]);
  } finally {
    await app.stop();
  }
});
