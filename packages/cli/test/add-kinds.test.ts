import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ADD_KINDS, type AddKind, type AddOptions } from "../src/add";
import { addIn, fixture, RESOURCE, S } from "./add-helpers";

const { app, check, typecheck, cleanup } = fixture();

afterAll(cleanup);

const SECONDS = 1000;

/** What each kind leaves behind: the add commands (a resource first, where the kind needs one), and the files. */
const KINDS: Record<
  AddKind,
  { steps: [AddKind, string, AddOptions?][]; files: string[] }
> = {
  service: {
    steps: [["service", "billing", { db: "sqlite" }]],
    files: ["src/services/billing/billing.service.ts"],
  },
  action: {
    steps: [["action", "getSummary"]],
    files: [
      `${S}/actions/get-summary.action.ts`,
      `${S}/actions/get-summary.test.ts`,
    ],
  },
  resource: {
    steps: [["resource", "order"]],
    files: [`${RESOURCE}/order.resource.ts`, `${RESOURCE}/order.table.ts`],
  },
  listener: {
    steps: [["listener", "send-receipt", { on: "orders.shipped" }]],
    files: [`${S}/listeners/send-receipt.listener.ts`],
  },
  schedule: {
    steps: [["schedule", "nightly-report"]],
    files: [`${S}/schedules/nightly-report.schedule.ts`],
  },
  workflow: {
    steps: [["workflow", "refund"]],
    files: [`${S}/workflows/refund.workflow.ts`],
  },
  socket: {
    steps: [["socket", "live"]],
    files: [`${S}/sockets/live.socket.ts`],
  },
  tool: {
    steps: [["tool", "findOrder"]],
    files: [`${S}/tools/find-order.tool.ts`],
  },
  webhook: {
    steps: [["webhook", "paymentEvents"]],
    files: [`${S}/webhooks/payment-events.webhook.ts`],
  },
  command: {
    steps: [
      ["resource", "order"],
      ["command", "ship", { resource: "order" }],
    ],
    files: [
      `${RESOURCE}/commands/ship.command.ts`,
      `${RESOURCE}/commands/ship.test.ts`,
    ],
  },
};

describe("brick add", () => {
  it("covers every kind it can add", () => {
    expect(Object.keys(KINDS).sort()).toEqual([...ADD_KINDS].sort());
  });

  for (const [kind, { steps, files }] of Object.entries(KINDS))
    it(
      `adds ${kind} and the app passes lint and bun test`,
      async () => {
        const root = await app();
        for (const [kind, name, options] of steps)
          await addIn(root, kind, name, options);
        for (const file of files)
          expect(existsSync(join(root, file))).toBe(true);
        await check(root);
      },
      60 * SECONDS,
    );

  it("typechecks every app above with tsc --noEmit", typecheck, 180 * SECONDS);
});
