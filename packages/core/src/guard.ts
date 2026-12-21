import { Effect } from "effect";

/**
 * Runs a `guard`: it passes when the effect succeeds with nothing, and refuses
 * by failing. Any other value, `false` or `null` or `0` or `""`, is a guard
 * written as the boolean `authorize` it replaced; letting it through would open
 * what the author meant to close, and refusing it as a 403 would hide the bug,
 * so it is a defect (500) at every place a guard runs.
 *
 * `Effect<boolean>` is assignable to `Effect<void>`, so the type system cannot
 * catch this one: the runtime must.
 */
export const runGuard = <E, R>(
  owner: string,
  guard: Effect.Effect<unknown, E, R>,
): Effect.Effect<void, E, R> =>
  Effect.flatMap(guard, (verdict) =>
    verdict === undefined
      ? Effect.void
      : Effect.die(
          new Error(
            `${owner}: guard returned ${JSON.stringify(verdict) ?? String(verdict)}. A guard fails to refuse the call (yield* new Forbidden()) and succeeds with nothing to allow it; it does not return a boolean.`,
          ),
        ),
  );

const REMOVED: Readonly<Record<string, string>> = {
  authorize:
    "`authorize` is gone: use `guard`, which fails to refuse the call (yield* new Forbidden()) instead of returning a boolean",
  context:
    "`context` is gone: declare `middleware: [...]` on the service, which provides the caller as a service (see `Brick.Middleware`)",
  listeners:
    "`listeners` is gone: declare each one on its service, `service.listener({ name, on, run })`, and give Brick.App the service",
  secrets:
    "`secrets` is gone: a plugin lists Effect Config values in `config`, a service in its own `config`, and an app sets values with a ConfigProvider in its `layer`",
  schedules:
    "`schedules` is gone: declare each one on its service, `service.schedule({ name, cron, run })`, and give Brick.App the service",
  identity:
    "`identity` is gone from the service: declare it on the middleware, `Brick.Middleware({ provides, resolve, identity })`",
};

/**
 * Refuses an option an earlier version took, where it would otherwise be
 * ignored: a call left open that its author meant to protect, or a listener
 * that never runs.
 *
 * @throws When `config` still has one of `keys`.
 */
export function rejectRemoved(
  owner: string,
  config: object,
  keys: readonly (keyof typeof REMOVED)[],
): void {
  for (const key of keys)
    if ((config as Record<string, unknown>)[key] !== undefined)
      throw new Error(`${owner}: ${REMOVED[key]}.`);
}
