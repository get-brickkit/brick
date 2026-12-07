import { expect, it, spyOn } from "bun:test";
import { Cause, Deferred, Effect, Schema } from "effect";
import { brick, defineService, toErrorResponse } from "../src";
import { track } from "./helpers";

/** Two actions that share one run, as an app's single-flight lookup does: `leader` runs it, `follower` waits for its exit. */
function shared() {
  const lookup = Deferred.makeUnsafe<string, never>();
  const started = Promise.withResolvers<void>();
  const service = defineService("shared");
  const output = Schema.Struct({ value: Schema.String });
  service.action({
    name: "leader",
    method: "GET",
    input: Schema.Struct({}),
    output,
    execute: () =>
      Effect.sync(() => started.resolve()).pipe(
        Effect.andThen(Effect.sleep("30 seconds")),
        Effect.as({ value: "done" }),
        Effect.onExit((exit) => Deferred.done(lookup, exit as never)),
      ),
  });
  service.action({
    name: "follower",
    method: "GET",
    input: Schema.Struct({}),
    output,
    execute: () => Effect.map(Deferred.await(lookup), (value) => ({ value })),
  });
  return { service, started: started.promise };
}

it("answers 499, not a logged 500, when a shared run the request waited on was interrupted", async () => {
  const { service, started } = shared();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const app = track(brick({ services: [service], requestLogging: false }));
    const url = `http://localhost:${app.listen(0).port}/api/shared`;
    const left = new AbortController();
    const leader = fetch(`${url}/leader`, { signal: left.signal }).catch(
      (error) => error,
    );
    await started;
    const follower = fetch(`${url}/follower`);
    await Bun.sleep(20);
    left.abort();
    await leader;

    const response = await follower;
    expect(response.status).toBe(499);
    expect(await response.json()).toMatchObject({
      code: "CLIENT_CLOSED_REQUEST",
      status: 499,
    });
    expect(errors).not.toHaveBeenCalled();
  } finally {
    errors.mockRestore();
  }
});

it("still reports an interrupt that comes with a failure or a defect", () => {
  const logged: unknown[][] = [];
  const logger = { error: (...args: unknown[]) => logged.push(args) };
  const cause = Cause.combine(Cause.interrupt(), Cause.die(new Error("boom")));
  const envelope = toErrorResponse(cause, { logger, requestId: "req_1" });
  expect(envelope.status).toBe(500);
  expect(envelope.code).toBe("INTERNAL_SERVER_ERROR");
  expect(logged[0]?.[0]).toBe("Unexpected action error");

  const quiet: unknown[][] = [];
  const closed = toErrorResponse(Cause.interrupt(), {
    logger: { error: (...args: unknown[]) => quiet.push(args) },
    requestId: "req_2",
  });
  expect(closed).toMatchObject({
    name: "ActionExecutionError",
    code: "CLIENT_CLOSED_REQUEST",
    status: 499,
    requestId: "req_2",
  });
  expect(quiet).toEqual([]);
});
