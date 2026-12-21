import { describe, expect, it, spyOn } from "bun:test";
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Scope,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";
import * as Brick from "../src";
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
      Brick.background(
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
      Brick.background(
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
      Brick.background(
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
      Brick.background(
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

  it("goes on after an interrupt from inside a run, and logs it", async () => {
    let runs = 0;
    const { result, lines } = await underTestClock(
      Brick.background(
        "interrupted",
        Effect.suspend(() => {
          runs++;
          return Effect.interrupt;
        }),
        { every: "10 seconds" },
      ),
      () =>
        Effect.gen(function* () {
          yield* advance("30 seconds");
          return runs;
        }),
    );
    expect(result).toBe(4);
    expect(lines.map((line) => line.message)).toEqual(
      Array(4).fill("[Brick] Background 'interrupted' was interrupted"),
    );
  });

  it("goes on after a run's own child fiber was interrupted", async () => {
    let runs = 0;
    const { result } = await underTestClock(
      Brick.background(
        "child",
        Effect.gen(function* () {
          runs++;
          const child = yield* Effect.forkChild(Effect.never);
          yield* Fiber.interrupt(child);
          yield* Fiber.join(child);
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
  });

  it("keeps its beats when every pause comes late, and does not drift", async () => {
    let runs = 0;
    // Each pause lasts 1 ms longer than asked, as a timer's does.
    const late = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.clockWith((clock) =>
        Effect.provideService(
          effect,
          Clock.Clock,
          Object.assign(Object.create(clock), {
            sleep: (duration: Duration.Duration) =>
              clock.sleep(Duration.sum(duration, Duration.millis(1))),
          }),
        ),
      );
    await Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* late(
        Layer.buildWithScope(
          Brick.background(
            "late",
            Effect.sync(() => void runs++),
            { every: "10 millis" },
          ),
          scope,
        ),
      );
      yield* settle;
      yield* advance("300 millis");
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    // Beats at 0, 11, 21, 31 ... 291: each follows its own beat, not the late wake before it (which would give 28).
    expect(runs).toBe(30);
  });

  it("stops with its scope", async () => {
    let runs = 0;
    const { lines } = await underTestClock(
      Brick.background(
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
    // Closing the scope is not an interrupt from inside the run.
    expect(lines).toEqual([]);
  });

  it("refuses a rate that is not positive", () => {
    expect(() =>
      Brick.background("zero", Effect.void, { every: "0 seconds" }),
    ).toThrow("every must be a positive duration");
  });
});

describe("background without every", () => {
  it("logs a failure once and ends", async () => {
    let runs = 0;
    const { result, lines } = await underTestClock(
      Brick.background(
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
    const roles = (role: Brick.Role) =>
      Layer.provide(
        Brick.background(
          `role-${role}`,
          Effect.sync(() => void runs++),
        ),
        Layer.succeed(Brick.ProcessRole)(role),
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
      Brick.App({
        services: [],
        requestLogging: false,
        layer: Brick.background(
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
      Brick.App({
        services: [],
        requestLogging: false,
        layer: Layer.effectDiscard(Effect.fail("no broker")),
      }),
    );
    await expect(app.start()).rejects.toBeDefined();
  });

  it("stops when the app stops", async () => {
    let runs = 0;
    const app = Brick.App({
      services: [],
      requestLogging: false,
      layer: Brick.background(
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
    Brick.spanStore.clear();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = track(
        Brick.App({
          services: [],
          requestLogging: false,
          telemetry: true,
          layer: Brick.background(
            "traced",
            Effect.fail(new Error("upstream said no")),
          ),
        }),
      );
      await app.start();
      await waitFor(() =>
        Brick.spanStore
          .spans()
          .some((span) => span.name === "background traced"),
      );
      const span = Brick.spanStore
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

  it("stops before the plugins do, so a poller never runs against a stopped plugin", async () => {
    let stopping = false;
    let runs = 0;
    let runsWhileStopping = 0;
    const plugin = Brick.Plugin({
      name: "@acme/slow-stop",
      app: ({ on }) => {
        on("stop", () =>
          Effect.sync(() => void (stopping = true)).pipe(
            Effect.andThen(Effect.sleep(80)),
          ),
        );
      },
    });
    const app = Brick.App({
      services: [],
      requestLogging: false,
      plugins: [plugin()],
      layer: Brick.background(
        "ordered",
        Effect.sync(() => {
          runs++;
          if (stopping) runsWhileStopping++;
        }),
        { every: 5 },
      ),
    });
    await app.start();
    await waitFor(() => runs >= 3);
    await app.stop();
    expect(stopping).toBe(true);
    expect(runsWhileStopping).toBe(0);
  });

  it("is built with the logger, tracer and role of the app, and the app's own layer cannot replace the tracer", async () => {
    Brick.spanStore.clear();
    const own: string[] = [];
    const base = Effect.runSync(Effect.tracer);
    const custom = Tracer.make({
      span: (options) => {
        own.push(options.name);
        return base.span(options);
      },
    } as Tracer.Tracer);
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        telemetry: true,
        layer: Layer.succeed(Tracer.Tracer)(custom) as any,
      }),
    );
    await app.runPromise(Effect.withSpan(Effect.void, "probe"));
    expect(Brick.spanStore.spans().map((span) => span.name)).toContain("probe");
    expect(own).toEqual([]);
  });

  it("lets the app's own layer replace the logger", async () => {
    const lines: string[] = [];
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        layer: Logger.layer([
          Logger.make(({ message }) => void lines.push(String(message))),
        ]) as any,
      }),
    );
    await app.runPromise(Effect.log("hello"));
    expect(lines).toEqual(["hello"]);
  });
});
