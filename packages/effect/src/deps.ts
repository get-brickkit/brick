import { Context, Effect } from "effect";
import type { AnyService } from "./service";

/** Deps Brick built: a `ctx.deps` it made is not a test's override of the real ones. Global, so a second copy of this package sees them. */
const built: WeakSet<object> = ((globalThis as any)[
  Symbol.for("brickkit.effect.deps.built")
] ??= new WeakSet());

/** Freezes `deps` and remembers that Brick made them. */
export function freezeAsBuiltDeps<T extends object>(deps: T): Readonly<T> {
  built.add(Object.freeze(deps));
  return deps;
}

/** The deps a caller passed to replace some of the service's, such as a fake in a test, or `undefined` when it passed none or only Brick's own. */
export function depsOverride(
  call: unknown,
): Record<string, unknown> | undefined {
  const deps = (call as { deps?: unknown } | undefined)?.deps;
  return deps && typeof deps === "object" && !built.has(deps)
    ? (deps as Record<string, unknown>)
    : undefined;
}

const isPlainObject = (value: unknown): value is object => {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * The deps of a service: a plain object of values by name, copied and frozen.
 *
 * @throws When `deps` is not a plain object, or a value is `undefined`.
 */
export function ownDeps(service: string, deps: unknown = {}) {
  if (!isPlainObject(deps))
    throw new Error(
      `Service "${service}": deps must be a plain object of values by name, such as { carrier: createCarrier() }`,
    );
  const snapshot: Record<string, unknown> = { ...deps };
  for (const [name, value] of Object.entries(snapshot))
    if (value === undefined)
      throw new Error(
        `Service "${service}": dep "${name}" is undefined; pass a value or leave it out`,
      );
  return freezeAsBuiltDeps(snapshot);
}

/** `deps` with an override on top: what a test replaced, kept for the call. */
export const withOverride = (
  deps: Readonly<Record<string, unknown>>,
  override: Record<string, unknown> | undefined,
) => (override ? freezeAsBuiltDeps({ ...deps, ...override }) : deps);

/** Where a listener a plugin added keeps the plugin's deps, so `useDeps()` in it returns them. */
export const PLUGIN_DEPS: unique symbol = Symbol.for(
  "brickkit.effect.plugin.deps",
) as never;

/** The deps the running listener or schedule sees, which `useDeps()` reads. Nothing outside one. */
export const AmbientDeps = Context.Reference<
  Readonly<Record<string, unknown>> | undefined
>("@brickkit/effect/AmbientDeps", { defaultValue: () => undefined });

/** `effect` with `deps` as what `useDeps()` returns inside it. */
export const withAmbientDeps = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  deps: Readonly<Record<string, unknown>>,
) => Effect.provideService(effect, AmbientDeps, deps);

/** The deps a plugin's listener runs with, set by the plugin install; `undefined` for the app's own. */
export const listenerDeps = (listener: object) =>
  (listener as { [PLUGIN_DEPS]?: Readonly<Record<string, unknown>> })[
    PLUGIN_DEPS
  ];

function makeAmbiguous(
  deps: Record<string, unknown>,
  name: string,
  firstService: string | undefined,
  otherService: string,
) {
  Object.defineProperty(deps, name, {
    enumerable: false,
    get() {
      throw new Error(
        `useDeps().${name} is ambiguous: services "${firstService}" and "${otherService}" both declare dep "${name}" with different values. Call useDeps(service) with the service you mean.`,
      );
    },
  });
}

/**
 * The deps of all of an app's services by name, which its listeners and
 * schedules see through `useDeps()`. A name two services give different
 * values has no single answer, so reading it throws.
 */
export function appDeps(
  services: readonly AnyService[],
): Readonly<Record<string, unknown>> {
  const deps: Record<string, unknown> = {};
  const owner = new Map<string, string>();
  for (const service of services)
    for (const [name, value] of Object.entries(service.deps)) {
      const seen = Object.getOwnPropertyDescriptor(deps, name);
      if (!seen) {
        owner.set(name, service.name);
        deps[name] = value;
      } else if ("value" in seen && seen.value !== value)
        makeAmbiguous(deps, name, owner.get(name), service.name);
    }
  return freezeAsBuiltDeps(deps);
}

/**
 * The deps of a service, for code that has no `ctx`: a listener, a schedule or
 * a workflow step. Actions, tools and socket handlers read `ctx.deps` instead.
 * File storages come as they were declared, so name the tenant with `in(tenant)`.
 *
 * `useDeps(service)` returns that service's deps, typed from it, anywhere.
 * Without an argument it is an Effect that returns what the running listener
 * or schedule sees: in one a plugin added, the deps of that install; in the
 * app's own, the deps of all the app's services by name, for code that cannot
 * import the service. A name two services give different values has no single
 * answer, so reading it throws.
 *
 * @param service - The service whose deps to return.
 * @returns The deps, typed from the service. Without `service`, an Effect of
 * them that dies outside a listener or schedule of a Brick app.
 * @example
 * const book = (orderId: string) => useDeps(orders).carrier.book(orderId);
 * const bookHere = (orderId: string) =>
 *   Effect.map(useDeps<{ carrier: Carrier }>(), (deps) => deps.carrier.book(orderId));
 */
export function useDeps<S extends AnyService>(service: S): S["deps"];
export function useDeps<T = Record<string, unknown>>(): Effect.Effect<T>;
export function useDeps(service?: AnyService): unknown {
  if (service) return service.deps;
  return Effect.flatMap(Effect.service(AmbientDeps), (deps) =>
    deps
      ? Effect.succeed(deps)
      : Effect.die(
          new Error(
            "useDeps() was called outside a Brick app: call it from a listener or a schedule (actions read ctx.deps), or pass the service: useDeps(service).",
          ),
        ),
  );
}
