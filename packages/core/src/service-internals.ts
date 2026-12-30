import type { ActionHost, AnyAction } from "./action";
import type { ActionCore } from "./action-core";
import { definitionSite } from "./definition-site";
import type { EventRef } from "./events/catalog";
import {
  APP_PART,
  type AppPart,
  type Declarable,
  type Declared,
  type PartKind,
  type SocketHost,
  USED_PART,
  type UsedPart,
} from "./part";
import type { AnyService } from "./service";
import type { SocketCore } from "./socket-core";

/** What the plugin system needs of a service beyond its public API. */
export interface ServiceInternals {
  /** Records the declarations; the returned function puts them back (a failed install's rollback). */
  snapshot(): () => void;
  /** Adds events a plugin declares to the catalog, as `service.events` lists them. */
  addEvents(refs: Readonly<Record<string, EventRef>>): void;
  /** Keeps a package's declaration, made to run with the service's `ctx`. */
  declare<T extends Declarable>(
    kind: PartKind<T>,
    made: T,
    site: string | undefined,
  ): Declared<T>;
  /** Keeps the action that a package makes, as \`service.action\` keeps one. */
  declareAction<T extends AnyAction>(
    make: (host: ActionHost, core: ActionCore) => T,
    site: string | undefined,
  ): T;
  /** Keeps the socket that a package makes: one name serves one socket of the service. */
  declareSocket<T extends Declarable>(
    kind: PartKind<T>,
    name: string,
    make: (host: SocketHost, core: SocketCore) => T,
    site: string | undefined,
  ): Declared<T>;
  /** What the packages declared, by kind. */
  declarations(): {
    readonly kind: PartKind;
    readonly declared: readonly Declared<Declarable>[];
  }[];
}

const internals = new WeakMap<object, ServiceInternals>();

type Declarations = Pick<
  ServiceInternals,
  "declare" | "declarations" | "declareAction" | "declareSocket"
>;

// One for all copies of this package: a package declares on a service that another copy made, and either copy serves it.
const SHARED = Symbol.for("brickkit.core.declarations");
// Not `??=`: with it on `globalThis`, Bun's compiler keeps every API of Bun in the executable.
const declarations: WeakMap<object, Declarations> =
  (globalThis as any)[SHARED] ?? new WeakMap();
(globalThis as any)[SHARED] = declarations;

export const setInternals = (service: object, own: ServiceInternals) => {
  internals.set(service, own);
  declarations.set(service, {
    declare: own.declare,
    declarations: own.declarations,
    declareAction: own.declareAction,
    declareSocket: own.declareSocket,
  });
};

export const internalsOf = (service: object): ServiceInternals =>
  internals.get(service)!;

/** Whether another installed copy of this package made the service: what this copy keeps beside its own services and handles is missing for it. */
export const isForeignService = (service: object) => !internals.has(service);

const notAService = (kind: string, name: string) =>
  new Error(
    `Brick: the ${kind} "${name}" cannot be declared: what it was given is not a service of this release of @brickkit/core. Pass what Brick.Service() returned, and see \`bun why @brickkit/core\` for a second copy.`,
  );

/**
 * Keeps the action that `make` returns on the service: its name is claimed
 * among the actions, and a plugin that fails takes it along.
 *
 * @param url - `import.meta.url` of the module that declares it, so errors name the app's file and not the package's.
 * @throws When another file declared that name, or `service` is not a service.
 */
export function declareAction<T extends AnyAction>(
  service: AnyService,
  { kind, name, url }: { kind: string; name: string; url: string },
  make: (host: ActionHost, core: ActionCore) => T,
): T {
  const own = declarations.get(service);
  if (!own) throw notAService(kind, name);
  return own.declareAction(make, definitionSite(url));
}

/**
 * Keeps `made` on the service, as a listener is kept: its name is claimed, its
 * `run` gets the service's `ctx`, and a plugin that fails takes it along.
 *
 * @throws When another file declared that name, or `service` is not a service.
 */
export function declareOn<T extends Declarable>(
  service: AnyService,
  kind: PartKind<T>,
  made: T,
): Declared<T> {
  const own = declarations.get(service);
  if (!own) throw notAService(kind.name, made.name);
  // Found here: the copy that made the service may be another one, which does not know the frames of this one.
  return own.declare(kind, made, definitionSite(kind.url));
}

/**
 * Keeps the socket that `make` returns on the service: a second one of its name
 * is refused, and a plugin that fails takes it along.
 *
 * @throws When the service has a socket of that name, or `service` is not a service.
 */
export function declareSocket<T extends Declarable>(
  service: AnyService,
  kind: PartKind<T>,
  name: string,
  make: (host: SocketHost, core: SocketCore) => T,
): Declared<T> {
  const own = declarations.get(service);
  // A copy of core from before this has no `declareSocket`.
  if (!own?.declareSocket) throw notAService(kind.name, name);
  return own.declareSocket(kind, name, make, definitionSite(kind.url));
}

/** Whether a value in `uses` brings a part. */
export const usedPartOf = (value: unknown): UsedPart | undefined =>
  (value as { readonly [USED_PART]?: UsedPart })[USED_PART];

/** What `value` is, for the error of a `use` that holds no part. */
function shown(value: unknown): string {
  if (typeof value === "function")
    return value.name ? `the function ${value.name}` : "a function";
  if (Array.isArray(value)) return "an array";
  if (typeof value !== "object" || value === null)
    return JSON.stringify(value) ?? String(value);
  const { name } = value as { name?: unknown };
  if (typeof name === "string") return `the object "${name}"`;
  const keys = Object.keys(value);
  return keys.length ? `an object with ${keys.join(", ")}` : "an empty object";
}

/** The parts that the app lists in `use`, which must be parts. */
export function listedParts(use: unknown): readonly AppPart[] {
  const refuse = (what: string, value: unknown) => {
    throw new Error(
      `Brick: ${what} in Brick.App() is ${shown(value)}, and no part. \`use\` is a list of what a package returns, such as telemetry({ otlp }) of @brickkit/telemetry. A plugin goes in \`plugins\`, and a service in \`services\`.`,
    );
  };
  if (use === undefined) return [];
  if (!Array.isArray(use)) refuse("`use`", use);
  for (const [index, part] of (use as unknown[]).entries())
    if ((part as AppPart | null | undefined)?.[APP_PART] !== true)
      refuse(`use[${index}]`, part);
  return use as AppPart[];
}

/**
 * The parts of an app: of what its services declared and of what they use, one
 * for each kind, then those that it lists in `use` (see `listedParts`).
 */
export function partsOf(
  services: readonly AnyService[],
  listed: readonly AppPart[] = [],
) {
  const kinds = new Map<
    string,
    { kind: PartKind; declared: Declared<Declarable>[] }
  >();
  for (const service of services)
    for (const { kind, declared } of declarations
      .get(service)
      ?.declarations() ?? []) {
      if (!declared.length) continue;
      const found = kinds.get(kind.name);
      if (found) found.declared.push(...declared);
      else kinds.set(kind.name, { kind, declared: [...declared] });
    }
  const used = new Map<string, { kind: UsedPart; values: Set<unknown> }>();
  for (const service of services)
    for (const value of service.uses) {
      const kind = usedPartOf(value);
      if (!kind) continue;
      const found = used.get(kind.name);
      if (found) found.values.add(value);
      else used.set(kind.name, { kind, values: new Set([value]) });
    }
  return [
    ...[...kinds.values()].map(({ kind, declared }) => kind.part(declared)),
    ...[...used.values()].map(({ kind, values }) => kind.part([...values])),
    ...listed,
  ];
}
