// Part of the recording script: deleted with it when classic core is.
import {
  auditTable as coreAudit,
  brick as coreBrick,
  defineDatabase as coreDatabase,
  defineListener as coreListener,
  defineService as coreService,
  eq as coreEq,
  integer as coreInteger,
  outboxTable as coreOutbox,
  resetGlobalRegistry,
  sqliteTable as coreSqliteTable,
  syncSchema,
  t,
  text as coreText,
} from "@brickkit/core";
import { crud as coreCrud } from "@brickkit/crud";
import { json } from "../../crud-helpers";
import {
  crudFields,
  routesOf,
  script,
  selectAudit,
  selectOutbox,
  stepAnswer,
} from "../../resource-parity-shared";

function classicApp() {
  resetGlobalRegistry();
  const orders = coreSqliteTable("orders", {
    id: coreInteger("id").primaryKey({ autoIncrement: true }),
    owner: coreText("owner").notNull(),
    status: coreText("status").notNull(),
  });
  const outbox = coreOutbox("sqlite");
  const audit = coreAudit("sqlite");
  const database = coreDatabase({ tables: { orders, outbox, audit } });
  const db: any = database.getDb();
  syncSchema([orders, outbox, audit], db);
  const service = coreService("shop", {
    database,
    context: ({ request }) => ({ user: request.headers.get("x-user") }),
    identity: (ctx) => (ctx.user ? { id: String(ctx.user) } : null),
    events: { shipped: t.Object({ id: t.Number() }) },
  });
  const order = service.resource({ name: "order", table: orders }).use(
    coreCrud({
      access: "public",
      fields: crudFields as any,
      routes: { count: { path: "/total" } },
    }),
  );
  const scope = {
    scope: ({ ctx }: any) => coreEq(orders.owner, String(ctx.user ?? "")),
  };
  order.action({
    name: "archive",
    record: true,
    access: scope,
    output: t.Object({ id: t.Number(), status: t.String() }),
    execute: ({ row }: any) => ({ id: row.id, status: row.status }),
  });
  order.command("ship", {
    errors: { NOT_PAID: { status: 409, message: "Only paid orders can ship" } },
    access: scope,
    decide: (row: any, _input: unknown, { error }: any) =>
      row.status !== "paid"
        ? error.NOT_PAID()
        : { set: { status: "shipped" }, emit: { shipped: { id: row.id } } },
  });
  const app = coreBrick({
    services: [service],
    events: {
      listeners: [coreListener({ name: "all", on: "*", run: () => {} })],
      dispatch: { timer: false },
    },
    docs: false,
    requestLogging: false,
  });
  const read = (query: string) => db.$client.query(query).all() as any[];
  return {
    app,
    base: "/api/shop/order",
    outbox: () =>
      read(selectOutbox).map((row) => ({
        ...row,
        payload: JSON.parse(row.payload),
      })),
    audit: () => read(selectAudit),
  };
}

export const scenarios: Record<string, (...args: any[]) => unknown> = {
  /** The script's answers, then the outbox, the audit log and the routes it left. */
  "resource-parity/script": async () => {
    const classic = classicApp();
    const answers = [];
    for (const [method, path, user, body] of script)
      answers.push(
        await stepAnswer(
          await json(
            classic.app,
            method,
            `${classic.base}${path}`,
            body,
            user ? { "x-user": user } : {},
          ),
        ),
      );
    return {
      answers,
      outbox: classic.outbox(),
      audit: classic.audit(),
      routes: routesOf(classic.app as never),
    };
  },
};
