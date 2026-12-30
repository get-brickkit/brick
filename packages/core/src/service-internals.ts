import { definitionSite } from "./definition-site";
import type { EventRef } from "./events/catalog";
import {
  type Declarable,
  type Declared,
  type PartKind,
  USED_PART,
  type UsedPart,
} from "./part";
import type { AnyService } from "./service";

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
  /** What the packages declared, by kind. */
  declarations(): {
    readonly kind: PartKind;
    readonly declared: readonly Declared<Declarable>[];
  }[];
}

const internals = new WeakMap<object, ServiceInternals>();

type Declarations = Pick<ServiceInternals, "declare" | "declarations">;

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
  });
};

export const internalsOf = (service: object): ServiceInternals =>
  internals.get(service)!;

/** Whether another installed copy of this package made the service: what this copy keeps beside its own services and handles is missing for it. */
export const isForeignService = (service: object) => !internals.has(service);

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
  if (!own)
    throw new Error(
      `Brick: the ${kind.name} "${made.name}" cannot be declared: what it was given is not a service of this release of @brickkit/core. Pass what Brick.Service() returned, and see \`bun why @brickkit/core\` for a second copy.`,
    );
  // Found here: the copy that made the service may be another one, which does not know the frames of this one.
  return own.declare(kind, made, definitionSite(kind.url));
}

/** Whether a value in `uses` brings a part. */
export const usedPartOf = (value: unknown): UsedPart | undefined =>
  (value as { readonly [USED_PART]?: UsedPart })[USED_PART];

/** The parts of what the services declared and of what they use, one for each kind. */
export function partsOf(services: readonly AnyService[]) {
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
  ];
}
