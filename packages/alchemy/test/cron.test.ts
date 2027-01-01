import { describe, expect, it } from "bun:test";
import * as Brick from "@brickkit/core";
import { nextCron } from "@brickkit/core/host";
import { Effect } from "effect";
import { cronTriggers, isDue, slotOf } from "../src/cloudflare/cron";

let names = 0;
const schedule = (
  when: { cron: string; timeZone?: string } | { every: string },
  more: object = {},
) =>
  Brick.Service(`cron_${++names}`).schedule({
    name: `job-${names}`,
    ...when,
    ...more,
    run: () => Effect.void,
  } as never);
const expressionOf = (...args: Parameters<typeof schedule>) =>
  cronTriggers([schedule(...args)])[0]!.expression;

const MINUTE = 60_000;
const NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

/** What Cloudflare takes of the fields this package writes, and when it fires: weekdays by name, in UTC. */
function cloudflare(expression: string) {
  const fields = expression.split(" ");
  expect(fields).toHaveLength(5);
  const values = (index: number, from: number, to: number) => {
    const text = fields[index]!;
    const all = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    if (text === "*") return new Set(all);
    const step = /^\*\/(\d+)$/.exec(text);
    if (step)
      return new Set(all.filter((v) => (v - from) % Number(step[1]) === 0));
    return new Set(
      text.split(",").map((part) => {
        if (index === 4) expect(NAMES).toContain(part);
        const value = index === 4 ? NAMES.indexOf(part) : Number(part);
        expect(all).toContain(value);
        return value;
      }),
    );
  };
  // Both would be ambiguous.
  expect(fields[2] === "*" || fields[4] === "*").toBe(true);
  const sets = [
    values(0, 0, 59),
    values(1, 0, 23),
    values(2, 1, 31),
    values(3, 1, 12),
    values(4, 0, 6),
  ];
  return (at: Date) =>
    sets[0]!.has(at.getUTCMinutes()) &&
    sets[1]!.has(at.getUTCHours()) &&
    sets[2]!.has(at.getUTCDate()) &&
    sets[3]!.has(at.getUTCMonth() + 1) &&
    sets[4]!.has(at.getUTCDay());
}

describe("a cron schedule", () => {
  it.each([
    ["* * * * *", "* * * * *"],
    ["*/15 * * * *", "*/15 * * * *"],
    ["5/10 * * * *", "5,15,25,35,45,55 * * * *"],
    ["*/7 * * * *", "0,7,14,21,28,35,42,49,56 * * * *"],
    ["0-30/10 9-11 * * *", "0,10,20,30 9,10,11 * * *"],
    ["0 0 1,15 * *", "0 0 1,15 * *"],
    ["0 0 ? * ?", "0 0 * * *"],
    ["0 0 1 jan,JUL *", "0 0 1 1,7 *"],
    // Brick's 0 and 7 are Sunday; Cloudflare's 1 is.
    ["0 9 * * 0", "0 9 * * SUN"],
    ["0 9 * * 7", "0 9 * * SUN"],
    ["0 9 * * 1-5", "0 9 * * MON,TUE,WED,THU,FRI"],
    ["0 9 * * sat", "0 9 * * SAT"],
    ["0 9 * * */2", "0 9 * * SUN,TUE,THU,SAT"],
    // Either day: every day, and Brick picks.
    ["0 9 13 * fri", "0 9 * * *"],
    // Both days, as a step counts as unrestricted.
    ["0 9 */2 * mon", "0 9 * * MON"],
    ["0 30 9 * * *", "30 9 * * *"],
    ["@yearly", "0 0 1 1 *"],
    ["@annually", "0 0 1 1 *"],
    ["@monthly", "0 0 1 * *"],
    ["@weekly", "0 0 * * SUN"],
    ["@daily", "0 0 * * *"],
    ["@midnight", "0 0 * * *"],
    ["@hourly", "0 * * * *"],
  ])("writes %s as %s", (cron, expected) => {
    expect(expressionOf({ cron })).toBe(expected);
  });

  it("moves to UTC, with both offsets of a zone that changes its clocks", () => {
    const daily = { cron: "0 9 * * *" };
    expect(expressionOf({ ...daily, timeZone: "Asia/Kolkata" })).toBe(
      "30 3 * * *",
    );
    expect(expressionOf({ ...daily, timeZone: "Europe/Berlin" })).toBe(
      "0 7,8 * * *",
    );
    expect(expressionOf({ ...daily, timeZone: "America/New_York" })).toBe(
      "0 13,14 * * *",
    );
    expect(
      expressionOf({ cron: "0 1 * * mon", timeZone: "Asia/Kolkata" }),
    ).toBe("30 19 * * SUN");
    expect(
      expressionOf({ cron: "0 20 * * sat", timeZone: "America/Los_Angeles" }),
    ).toBe("0 3,4 * * SUN");
  });

  it("fires at every due time of Brick's cron, and Brick refuses the others", () => {
    const expressions = [
      "0 9 * * *",
      "30 2 * * *", // skipped once a year where the clocks jump, and twice there when they go back
      "*/20 0-3 * * *",
      "15 23 * * 1-5",
      "0 1 1 * *",
      "45 23 31 * *",
      "0 0 1 jan,jul *",
      "30 0 28-31 2 *",
      "0 0 13 * fri",
      "0 5 */2 * mon",
      "@weekly",
    ];
    const zones = [
      "UTC",
      "Asia/Kolkata",
      "Asia/Kathmandu",
      "Europe/Berlin",
      "America/New_York",
      "America/St_Johns",
      "Australia/Lord_Howe",
      "Pacific/Kiritimati",
      "Pacific/Pago_Pago",
      "Africa/Casablanca",
    ];
    const from = Date.UTC(2027, 0, 1);
    const until = Date.UTC(2028, 2, 2);
    for (const timeZone of zones)
      for (const cron of expressions) {
        const made = schedule({ cron, timeZone });
        const [trigger] = cronTriggers([made]);
        const fires = cloudflare(trigger!.expression);
        const due = new Set<number>();
        for (
          let at = nextCron(made.cron!, new Date(from - 1), timeZone)!;
          at.getTime() < until;
          at = nextCron(made.cron!, at, timeZone)!
        ) {
          due.add(at.getTime());
          if (!fires(at))
            throw new Error(
              `${cron} ${timeZone}: '${trigger!.expression}' misses ${at.toISOString()}`,
            );
        }
        // The fires of two months around a clock change, each judged by Brick.
        for (
          let at = Date.UTC(2027, 2, 1);
          at < Date.UTC(2027, 3, 30);
          at += 5 * MINUTE
        )
          if (fires(new Date(at)) && isDue(made, new Date(at)) !== due.has(at))
            throw new Error(
              `${cron} ${timeZone}: wrong at ${new Date(at).toISOString()}`,
            );
      }
  }, 60_000);

  it("runs once in an hour that comes twice, and once when its time is skipped", () => {
    const berlin = schedule({ cron: "30 2 * * *", timeZone: "Europe/Berlin" });
    // 2027-10-31: 02:30 comes at 00:30 and at 01:30 UTC.
    expect(isDue(berlin, new Date("2027-10-31T00:30:00Z"))).toBe(true);
    expect(isDue(berlin, new Date("2027-10-31T01:30:00Z"))).toBe(false);
    // 2027-03-28: 02:30 does not exist, and runs at 03:30, which is 01:30 UTC.
    expect(isDue(berlin, new Date("2027-03-28T01:30:00Z"))).toBe(true);
    expect(isDue(berlin, new Date("2027-03-28T00:30:00Z"))).toBe(false);
  });

  it("is refused with seconds", () => {
    expect(() => expressionOf({ cron: "30 0 9 * * *" })).toThrow(
      /schedule 'job-\d+' cannot be a Cloudflare Cron Trigger: '30 0 9/,
    );
    expect(() => expressionOf({ cron: "*/10 * * * * *" })).toThrow("seconds");
  });
});

describe("an interval", () => {
  it.each([
    ["1m", "* * * * *"],
    ["5m", "*/5 * * * *"],
    ["30m", "*/30 * * * *"],
    ["1h", "0 * * * *"],
    ["6h", "0 */6 * * *"],
    ["12h", "0 */12 * * *"],
    ["1d", "0 0 * * *"],
  ])("of %s is %s", (every, expected) => {
    expect(expressionOf({ every })).toBe(expected);
    expect(isDue(schedule({ every }), new Date(0))).toBe(true);
  });

  it.each(["30s", "90s", "7m", "90m", "5h", "2d"])(
    "of %s is refused",
    (every) => {
      expect(() => expressionOf({ every })).toThrow(/schedule 'job-\d+'/);
    },
  );
});

describe("cronTriggers", () => {
  it("shares a trigger between schedules of one expression, and leaves out the disabled", () => {
    const one = schedule({ cron: "0 9 * * *" });
    const two = schedule({ cron: "0 9 * * *" });
    const three = schedule({ every: "1h" });
    const off = schedule({ every: "10s" }, { enabled: false });
    expect(cronTriggers([one, two, three, off])).toEqual([
      { expression: "0 9 * * *", schedules: [one, two] },
      { expression: "0 * * * *", schedules: [three] },
    ]);
  });

  it("takes the whole minute of a fire as its due time", () => {
    expect(slotOf(Date.UTC(2027, 0, 1, 9, 0, 12, 345))).toEqual(
      new Date(Date.UTC(2027, 0, 1, 9)),
    );
  });
});
