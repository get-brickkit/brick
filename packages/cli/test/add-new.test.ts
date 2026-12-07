import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AddKind, AddOptions } from "../src/add";
import { runCli } from "./helpers";
import { addIn, fixture, read, refuses } from "./add-helpers";

const { brickNew, check, typecheck, cleanup } = fixture();

afterAll(cleanup);

const SECONDS = 1000;
const S = "src/services/todos";
const BILLING = "src/services/billing";

/** Every kind, on the app `brick new` writes: a name and the file it must leave. */
const STEPS: [AddKind, string, AddOptions, string][] = [
  ["action", "listStats", {}, `${S}/actions/list-stats.action.ts`],
  ["resource", "label", {}, `${S}/resources/label/label.resource.ts`],
  [
    "command",
    "archive",
    { resource: "label" },
    `${S}/resources/label/commands/archive.command.ts`,
  ],
  [
    "listener",
    "notify-done",
    { on: "todos.completed" },
    `${S}/listeners/notify-done.listener.ts`,
  ],
  [
    "schedule",
    "nightly-cleanup",
    {},
    `${S}/schedules/nightly-cleanup.schedule.ts`,
  ],
  ["workflow", "purge", {}, `${S}/workflows/purge.workflow.ts`],
  ["socket", "live", {}, `${S}/sockets/live.socket.ts`],
  ["tool", "findTodo", {}, `${S}/tools/find-todo.tool.ts`],
  ["webhook", "stripeEvents", {}, `${S}/webhooks/stripe-events.webhook.ts`],
  // A second service ends the default: the rest name theirs.
  ["service", "billing", { db: "sqlite" }, `${BILLING}/billing.service.ts`],
  [
    "action",
    "getInvoice",
    { service: "billing" },
    `${BILLING}/actions/get-invoice.action.ts`,
  ],
];

describe("brick add on the app brick new writes", () => {
  it(
    "adds every kind, and lint (recommended and layout), tsc and bun test pass",
    async () => {
      const root = await brickNew();
      const before = await runCli(["lint"], { cwd: root });
      expect({ code: before.code, out: before.stdout + before.stderr }).toEqual(
        { code: 0, out: expect.stringContaining("No lint problems") },
      );
      for (const [kind, name, options, file] of STEPS) {
        // brick({ ... }) throws on a schedule with no scheduleTable(): brick add refuses until a database has one.
        if (kind === "schedule") {
          await refuses(root, "scheduleTable", kind, name, options);
          await Bun.write(
            join(root, `${S}/todos.service.ts`),
            read(root, `${S}/todos.service.ts`)
              .replace(
                "import { defineDatabase,",
                "import { defineDatabase, scheduleTable,",
              )
              .replace(
                "tables: {",
                `tables: { schedules: scheduleTable("sqlite"),`,
              ),
          );
        }
        await addIn(root, kind, name, options);
        expect(existsSync(join(root, file))).toBe(true);
      }
      // The template has a memory storage: no action is left without its rate limit.
      for (const file of [
        `${S}/actions/list-stats.action.ts`,
        `${BILLING}/actions/get-invoice.action.ts`,
      ]) {
        const source = read(root, file);
        expect(source).toContain("  public: true,\n");
        expect(source).toContain("rateLimit:");
      }
      // As after `brick new`'s install: the migration the app's tests apply, now with the new tables.
      const generated = await runCli(["db", "generate", "--name", "init"], {
        cwd: root,
      });
      expect({ code: generated.code, err: generated.stderr }).toMatchObject({
        code: 0,
      });
      await check(root);
      const lint = await runCli(["lint"], { cwd: root });
      expect({ code: lint.code, out: lint.stdout + lint.stderr }).toEqual({
        code: 0,
        out: expect.stringContaining("No lint problems"),
      });
    },
    120 * SECONDS,
  );

  it("typechecks the app above with tsc --noEmit", typecheck, 180 * SECONDS);
});
