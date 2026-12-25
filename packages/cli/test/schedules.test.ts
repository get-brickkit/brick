import { expect, it } from "bun:test";
import { formatSchedules } from "../src/schedules";

it("formats a schedule that never ran", () => {
  expect(
    formatSchedules([
      {
        name: "a",
        kind: "handler",
        every: 90_000,
        enabled: true,
        nextRunAt: null,
        running: false,
        attempts: 0,
        lastSuccessAt: null,
        runs: [],
      },
    ]).split("\n")[1],
  ).toBe("a     every 90s  not started yet  never");
});
