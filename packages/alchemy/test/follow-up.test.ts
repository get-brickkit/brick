import { describe, expect, it } from "bun:test";
import { makeFollowUps } from "../src/cloudflare/follow-up";

const at = (ms: number) => new Date(ms);

describe("the message after a batch", () => {
  it("comes when the next work is due, and not when nothing is open", () => {
    const { next } = makeFollowUps();
    expect(next(undefined, 0)).toBeUndefined();
    expect(next(at(2500), 0)).toBe(3);
  });

  it("comes for work that is due now or was before", () => {
    expect(makeFollowUps().next(at(0), 0)).toBe(1);
    expect(makeFollowUps().next(at(-60_000), 0)).toBe(1);
  });

  it("waits at most the 12 hours a queue can hold it", () => {
    expect(makeFollowUps().next(at(3 * 86_400_000), 0)).toBe(43_200);
  });

  it("is not sent when one of this isolate fires by then", () => {
    const { next } = makeFollowUps();
    expect(next(at(10_000), 0)).toBe(10);
    expect(next(at(10_000), 1000)).toBeUndefined();
    expect(next(at(60_000), 1000)).toBeUndefined();
  });

  it("is sent when the one this isolate sent fires later, or has fired", () => {
    const { next } = makeFollowUps();
    expect(next(at(60_000), 0)).toBe(60);
    expect(next(at(5000), 1000)).toBe(4);
    expect(next(at(5000), 5000)).toBe(1);
  });

  it("does not pile up in an outage", () => {
    const { next } = makeFollowUps();
    let sent = 0;
    // A hundred batches a second for a minute, and the work stays due.
    for (let now = 0; now < 60_000; now += 10)
      if (next(at(0), now) !== undefined) sent++;
    expect(sent).toBeLessThanOrEqual(60);
  });

  it("is sent again when it could not be sent", () => {
    const { next, failed } = makeFollowUps();
    expect(next(at(1000), 0)).toBe(1);
    failed();
    expect(next(at(1000), 0)).toBe(1);
  });
});
