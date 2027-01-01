import type { EventRef } from "./events/catalog";

/** What the plugin system needs of a service beyond its public API. */
export interface ServiceInternals {
  /** Records the declarations; the returned function puts them back (a failed install's rollback). */
  snapshot(): () => void;
  /** Adds events a plugin declares to the catalog, as `service.events` lists them. */
  addEvents(refs: Readonly<Record<string, EventRef>>): void;
}

const internals = new WeakMap<object, ServiceInternals>();

export const setInternals = (service: object, own: ServiceInternals) =>
  void internals.set(service, own);

export const internalsOf = (service: object): ServiceInternals =>
  internals.get(service)!;

/** Whether another installed copy of this package made the service: what this copy keeps beside its own services and handles is missing for it. */
export const isForeignService = (service: object) => !internals.has(service);
