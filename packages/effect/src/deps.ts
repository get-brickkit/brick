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

/**
 * The deps of a service, for code that has no `ctx`: a listener, a schedule or
 * a workflow step. Actions, tools and socket handlers read `ctx.deps` instead.
 * File storages come as they were declared, so name the tenant with `in(tenant)`.
 *
 * @param service - The service whose deps to return.
 * @returns The deps, typed from the service.
 * @example
 * const book = (orderId: string) => useDeps(orders).carrier.book(orderId);
 */
export function useDeps<S extends AnyService>(service: S): S["deps"] {
  return service.deps;
}
