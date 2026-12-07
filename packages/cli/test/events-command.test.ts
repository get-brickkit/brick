import { afterAll, describe, expect, it } from "bun:test";
import type { BrickApp } from "@brickkit/core";
import { formatDeadDeliveries, runEventsCommand } from "../src/events";

const entry = new URL("./fixtures/events-dead.ts", import.meta.url).pathname;

afterAll(async () => {
  const { default: app } = (await import(entry)) as { default: BrickApp };
  await app.shutdown();
});

describe("brick events", () => {
  it("lists the dead deliveries and puts them back in line", async () => {
    const { seedDead } = await import(entry);
    seedDead();

    const listing = await runEventsCommand(entry);
    expect(listing).toMatch(/^DELIVERY\s+ATTEMPTS\s+OCCURRED\s+LAST ERROR/);
    expect(listing).toMatch(
      /evt_dead:collector\s+8\s+\S+\s+CRM answered 503$/m,
    );

    expect(await runEventsCommand(entry, { retry: "nope" })).toBe(
      "No dead delivery 'nope'.",
    );
    expect(
      await runEventsCommand(entry, { retry: "evt_dead:collector" }),
    ).toContain("Put 1 dead delivery back in line");
    expect(await runEventsCommand(entry)).toBe("No dead deliveries.");
    expect(await runEventsCommand(entry, { retry: "all" })).toBe(
      "No dead deliveries.",
    );
  });

  it("says when it shows only the newest", () => {
    const dead = {
      deliveryId: "evt_1:l",
      eventId: "evt_1",
      name: "a.b",
      listener: "l",
      attempts: 8,
      lastError: null,
      occurredAt: "2026-12-08T00:00:00.000Z",
      traceId: null,
    };
    expect(formatDeadDeliveries([dead], 150)).toEndWith(
      "1 of 150 dead deliveries, newest first.",
    );
  });
});
