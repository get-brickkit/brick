// Part of the recording script: deleted with it when classic core is.
import { inspect } from "node:util";
import { spyOn } from "bun:test";
import {
  ActionExecutionError,
  ValidationError,
  defineAction as coreAction,
  brick as coreBrick,
  defineDatabase as coreDatabase,
  defineService as coreService,
  integer as coreInteger,
  resetGlobalRegistry,
  sqliteTable as coreSqliteTable,
  syncSchema,
  t as coreT,
  text as coreText,
} from "@brickkit/core";
import { crud as coreCrud } from "@brickkit/crud";
import { json } from "../../crud-helpers";
import {
  actionAnswer,
  bulkAnswer,
  bulkBody,
  fields,
  hookErrors,
  readAnswer,
  script,
  scriptAnswer,
  selectSteps,
} from "../../crud-parity-shared";

const kinds = hookErrors({ ActionExecutionError, ValidationError });

function classicApp(
  hooks: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  resetGlobalRegistry();
  const table = coreSqliteTable("articles", {
    id: coreInteger("id").primaryKey({ autoIncrement: true }),
    name: coreText("name").notNull().unique(),
    note: coreText("note"),
    rank: coreInteger("rank").notNull().default(0),
  });
  const database = coreDatabase({ tables: [table] });
  syncSchema([table], database.getDb());
  const service = coreService("classic", { database });
  service.resource({ name: "article", table, id: table.id }).use(
    coreCrud({
      access: { authorize: () => true },
      operations: { bulkCreate: true, bulkDelete: true },
      fields: { ...fields, ...extra } as any,
      hooks: hooks as any,
    }),
  );
  return {
    app: coreBrick({ services: [service], docs: false, requestLogging: false }),
    base: "/api/classic/article",
  };
}

/** A bulk create whose second item makes `hook` run; what classic answered and logged. */
async function bulk(
  hook: (data: any) => unknown,
  answerOf: (response: Response, log: any) => Promise<unknown>,
) {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { app, base } = classicApp({
      beforeCreate: ({ data }: any) => hook(data),
    });
    log.mockClear();
    return await answerOf(
      await json(app, "POST", `${base}/bulk-create`, bulkBody),
      log,
    );
  } finally {
    log.mockRestore();
  }
}

export const scenarios: Record<string, (...args: any[]) => unknown> = {
  "crud-parity/script": async () => {
    const { app, base } = classicApp();
    const answers = [];
    for (const [method, path, body] of script)
      answers.push(
        await scriptAnswer(await json(app, method, `${base}${path}`, body)),
      );
    return answers;
  },

  "crud-parity/select-include": async () => {
    const { app, base } = classicApp(
      {},
      {
        tag: {
          read: true,
          schema: coreT.String(),
          resolve: ({ rows }: any) => rows.map((row: any) => `#${row.id}`),
        },
      },
    );
    const answers = [];
    for (const [method, path, body] of selectSteps)
      answers.push(
        await readAnswer(await json(app, method, `${base}${path}`, body)),
      );
    return answers;
  },

  "crud-parity/openapi-id": () => {
    const { paths } = (classicApp().app as any).openApiDocument();
    const path =
      paths["/api/classic/article/{id}"] ?? paths["/api/classic/article/:id"];
    return JSON.stringify(
      path?.get?.parameters?.find((parameter: any) => parameter.name === "id")
        ?.schema,
    );
  },

  "crud-parity/bulk-hook": (kind: string) =>
    bulk(
      (data) => {
        if (data.name === "bad") throw kinds[kind]!();
      },
      (response, log) => bulkAnswer(response, log, inspect),
    ),

  "crud-parity/bulk-hook-action": (kind: string) => {
    const inner = coreAction({
      execute: () => {
        throw kinds[kind]!();
      },
    } as any);
    return bulk(async (data) => {
      if (data.name === "bad") await (inner as any).run({});
    }, actionAnswer);
  },
};
