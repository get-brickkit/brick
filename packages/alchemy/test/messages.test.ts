import { describe, expect, it } from "bun:test";
import * as Brick from "@brickkit/core";
import { RecordingHooks } from "@brickkit/core/host";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { makeFollowUps, recordingHooks } from "../src/cloudflare/messages";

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

describe("the messages around a commit", () => {
  /** Records an event beside a write, and lists what happened, with the writes that others see at that moment. */
  const place = async (options: { fails?: boolean; rollsBack?: boolean }) => {
    const orders = sqliteTable("orders", { id: text("id").primaryKey() });
    const database = Brick.Database("messages", {
      sqlite: ":memory:",
      tables: { orders, outbox: Brick.outboxTable("sqlite") },
    });
    const service = Brick.Service("messages", { database });
    service.listener({ name: "any", on: "*", run: () => Effect.void });
    const happened: string[] = [];
    const send = (name: string) =>
      Effect.suspend(() => {
        happened.push(name);
        return options.fails
          ? Effect.die(new Error("the queue is away"))
          : Effect.void;
      });
    const program = Effect.gen(function* () {
      const brick = yield* Brick.RunningApp;
      yield* brick.run(Brick.syncSchema(database));
      const db = yield* brick.run(database.Database);
      yield* Effect.exit(
        brick.run(
          Brick.runInTransaction(db, (tx) =>
            Effect.gen(function* () {
              yield* tx.insert(orders).values({ id: "1" });
              yield* Brick.emitEvent("order.placed", {});
              yield* Brick.emitEvent("order.noted", {});
              happened.push("commit");
              if (options.rollsBack) return yield* Effect.fail(new Error("no"));
            }),
          ),
        ),
      );
      return (yield* db.select().from(orders)).length;
    }).pipe(
      Effect.provide(
        Brick.layer(
          Brick.App({
            services: [service],
            events: { dispatch: { timer: false } },
          }),
        ).pipe(
          Layer.provideMerge(HttpRouter.layer),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(
            Layer.succeed(RecordingHooks)(
              recordingHooks({ recover: send("recover"), now: send("now") }),
            ),
          ),
        ),
      ),
    );
    const rows = await Effect.runPromise(program as Effect.Effect<number>);
    return { rows, happened };
  };

  it("sends one to recover before the commit, and one for now after it", async () => {
    expect(await place({})).toEqual({
      rows: 1,
      happened: ["recover", "commit", "now"],
    });
  });

  it("keeps the user's writes when the queue is away", async () => {
    expect((await place({ fails: true })).rows).toBe(1);
  });

  it("sends nothing for now after a rollback", async () => {
    expect(await place({ rollsBack: true })).toEqual({
      rows: 0,
      happened: ["recover", "commit"],
    });
  });
});
