import { describe, expect, it, spyOn } from "bun:test";
import {
  Cause,
  Effect,
  Exit,
  Layer,
  Logger,
  Scope,
  type Duration,
} from "effect";
import { TestClock } from "effect/testing";
import { ProcessRole, background, brick, spanStore, type Role } from "../src";
import { track } from "./helpers";

/** The error lines a `Logger` caught: the message and the pretty-printed cause. */
const catchLogs = () => {
  const lines: { message: string; cause: string }[] = [];
  const layer = Logger.layer([
    Logger.make(({ message, cause }) => {
      lines.push({
        message: String(message),
        cause: cause.reasons.length ? Cause.pretty(cause) : "",
      });
    }),
  ]);
  return { lines, layer };
};

/** Builds `layer` in its own scope under a TestClock, runs `body`, then closes the scope. */
const underTestClock = <A>(
  layer: Layer.Layer<never, never, never>,
  body: (scope: Scope.Closeable) => Effect.Effect<A>,
  logs = catchLogs(),
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Layer.buildWithScope(layer, scope);
    yield* settle;
    const result = yield* body(scope);
    yield* Scope.close(scope, Exit.void);
    return { result, lines: logs.lines };
  }).pipe(
    Effect.provide(logs.layer),
    Effect.provide(TestClock.layer()),
    Effect.runPromise,
  );

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 3 }));
const advance = (by: Duration.Input) =>
  TestClock.adjust(by).pipe(Effect.andThen(settle));

describe("background with every", () => {
  it("runs at a fixed rate", async () => {
    let runs = 0;
    await underTestClock(
      background(
        "rate",
        Effect.sync(() => void runs++),
        { every: "10 seconds" },
      ),
      () =>
        Effect.gen(function* () {
          expect(runs).toBe(1);
          yield* advance("9 seconds");
          expect(runs).toBe(1);
          yield* advance("1 second");
          expect(runs).toBe(2);
          yield* advance("30 seconds");
          expect(runs).toBe(5);
        }),
    );
  });

  it("skips the beats a slow run covers, and never overlaps", async () => {
    let started = 0;
    let running = 0;
    let overlapped = false;
    await underTestClock(
      background(
        "busy",
        Effect.gen(function* () {
          started++;
          if (++running > 1) overlapped = true;
          yield* Effect.sleep("25 seconds");
          running--;
        }),
        { every: "10 seconds" },
      ),
      () =>
        Effect.gen(function* () {
          expect(started).toBe(1);
          // The beats at 10 and 20 pass while the run goes on.
          yield* advance("24 seconds");
          expect(started).toBe(1);
          // It ends at 25 and the next beat is 30: not at 25 at once.
          yield* advance("1 second");
          expect(started).toBe(1);
          yield* advance("4 seconds");
          expect(started).toBe(1);
          yield* advance("1 second");
          expect(started).toBe(2);
          expect(overlapped).toBe(false);
        }),
    );
  });

  it("logs a failure as the full cause and keeps going", async () => {
    let runs = 0;
    const { result: lines, lines: logged } = await underTestClock(
      background(
        "failing",
        Effect.suspend(() => {
          runs++;
          return Effect.fail(new Error("queue is down"));
        }),
        { every: "10 seconds" },
      ),
      () =>
        Effect.gen(function* () {
          yield* advance("30 seconds");
          return runs;
        }),
    );
    expect(lines).toBe(4);
    expect(logged).toHaveLength(4);
    expect(logged[0]!.message).toBe("[Brick] Background 'failing' failed");
    expect(logged[0]!.cause).toContain("queue is down");
  });

  it("logs a defect as the full cause and keeps going", async () => {
    let runs = 0;
    const { result, lines } = await underTestClock(
      background(
        "throwing",
        Effect.sync(() => {
          runs++;
          throw new Error("kaboom");
        }),
        { every: "10 seconds" },
      ),
      () =>
        Effect.gen(function* () {
          yield* advance("20 seconds");
          return runs;
        }),
    );
    expect(result).toBe(3);
    expect(lines).toHaveLength(3);
    expect(lines[0]!.cause).toContain("kaboom");
  });

  it("stops with its scope", async () => {
    let runs = 0;
    await underTestClock(
      background(
        "scoped",
        Effect.sync(() => void runs++),
        { every: "10 seconds" },
      ),
      (scope) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          yield* advance("1 minute");
          expect(runs).toBe(1);
        }),
    );
  });

  it("refuses a rate that is not positive", () => {
    expect(() =>
      background("zero", Effect.void, { every: "0 seconds" }),
    ).toThrow("every must be a positive duration");
  });
});

describe("background without every", () => {
  it("logs a failure once and ends", async () => {
    let runs = 0;
    const { result, lines } = await underTestClock(
      background(
        "once",
        Effect.suspend(() => {
          runs++;
          return Effect.die(new Error("boom"));
        }),
      ),
      () =>
        Effect.gen(function* () {
          yield* advance("1 minute");
          return runs;
        }),
    );
    expect(result).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.cause).toContain("boom");
  });

  it("is not run by an api process", async () => {
    let runs = 0;
    const roles = (role: Role) =>
      Layer.provide(
        background(
          `role-${role}`,
          Effect.sync(() => void runs++),
        ),
        Layer.succeed(ProcessRole)(role),
      );
    await underTestClock(roles("api"), () =>
      Effect.sync(() => expect(runs).toBe(0)),
    );
    await underTestClock(roles("worker"), () =>
      Effect.sync(() => expect(runs).toBe(1)),
    );
    await underTestClock(roles("all"), () =>
      Effect.sync(() => expect(runs).toBe(2)),
    );
  });
});

const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(10);
  if (!condition()) throw new Error("Timed out");
};

describe("background in an app", () => {
  it("starts at start(), before any request", async () => {
    let runs = 0;
    const app = track(
      brick({
        services: [],
        requestLogging: false,
        layer: background(
          "boot",
          Effect.sync(() => void runs++),
        ),
      }),
    );
    expect(runs).toBe(0);
    await app.start();
    await waitFor(() => runs === 1);
  });

  it("fails start() when the layer fails to build", async () => {
    const app = track(
      brick({
        services: [],
        requestLogging: false,
        layer: Layer.effectDiscard(Effect.fail("no broker")),
      }),
    );
    await expect(app.start()).rejects.toBeDefined();
  });

  it("stops when the app stops", async () => {
    let runs = 0;
    const app = brick({
      services: [],
      requestLogging: false,
      layer: background(
        "stopping",
        Effect.sync(() => void runs++),
        { every: 5 },
      ),
    });
    await app.start();
    await waitFor(() => runs >= 3);
    await app.stop();
    const after = runs;
    await Bun.sleep(40);
    expect(runs).toBe(after);
  });

  it("is a root span with the run's logs, and logs a failure with its cause", async () => {
    spanStore.clear();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = track(
        brick({
          services: [],
          requestLogging: false,
          telemetry: true,
          layer: background(
            "traced",
            Effect.fail(new Error("upstream said no")),
          ),
        }),
      );
      await app.start();
      await waitFor(() =>
        spanStore.spans().some((span) => span.name === "background traced"),
      );
      const span = spanStore
        .spans()
        .find((item) => item.name === "background traced")!;
      expect(span.parentSpanId).toBeUndefined();
      expect(span.attributes["brick.background"]).toBe("traced");
      expect(span.status).toBe("error");
      const printed = errors.mock.calls.flat().join("\n");
      expect(printed).toContain("Background 'traced' failed");
      expect(printed).toContain("upstream said no");
    } finally {
      errors.mockRestore();
    }
  });
});
