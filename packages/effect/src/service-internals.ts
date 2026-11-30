/** What the plugin system needs of a service beyond its public API. */
export interface ServiceInternals {
  /** Records the declarations; the returned function puts them back (a failed install's rollback). */
  snapshot(): () => void;
}

const internals = new WeakMap<object, ServiceInternals>();

export const setInternals = (service: object, own: ServiceInternals) =>
  void internals.set(service, own);

export const internalsOf = (service: object): ServiceInternals =>
  internals.get(service)!;
