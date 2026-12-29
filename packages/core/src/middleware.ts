import { Context, Effect, Option } from "effect";
import { CurrentIdentity, identityOf, type Identity } from "./actor";
import type { ErrorCheck, ErrorClass, ErrorClasses } from "./errors";
import { refuseIgnored } from "./guard";
import { handler, type Handled, type Yielded } from "./handler";

/** What `Brick.Middleware` returns: it resolves the caller from the request and provides it as a service. */
export interface Middleware<Id, A, R> {
  readonly provides: Context.Service<Id, A>;
  /** The error classes `resolve` may fail with besides the standard ones. */
  readonly error: ErrorClasses;
  /** Resolves the value from the request. */
  readonly resolve: (request: Request) => Effect.Effect<A, unknown, R>;
  /** Maps the value to the identity Brick keys by, when it declared one. */
  readonly identity: ((value: A) => Identity | null | undefined) | undefined;
}

/** Any middleware, whatever it provides. */
export type AnyMiddleware = Middleware<any, any, any>;

/** The services a list of middleware provides. */
export type Provided<M extends readonly AnyMiddleware[]> =
  Context.Service.Identifier<M[number]["provides"]>;

/**
 * Marks `T` in an action's requirements as provided by its service's
 * middleware. `run` does not require it (see `Clean`); `Brick.App({ actions })`
 * reads it to know the layer need not provide `T`.
 *
 * A `type` with a plain key, not an `interface`: the type of every action
 * behind middleware holds it, and an app's declarations write it out, as it has
 * no public name.
 */
export type Via<T> = { readonly "~via": T };

/** The requirements of an action as a caller provides them: without the markers. */
export type Clean<R> = Exclude<R, Via<any>>;

/** The services an action's requirements mark as provided by its middleware. */
export type ViaOf<R> = R extends Via<infer T> ? T : never;

/** What an action behind these middleware requires of its caller: what they provide, and the mark that says so. */
export type Supplied<M extends readonly AnyMiddleware[]> = [
  Provided<M>,
] extends [never]
  ? never
  : Provided<M> | Via<Provided<M>>;

/** What a list of middleware needs of the app's layer: what each `resolve` requires, less what an earlier one provides. */
export type Needed<M extends readonly AnyMiddleware[]> = Exclude<
  Effect.Services<ReturnType<M[number]["resolve"]>>,
  Provided<M>
>;

/** `unknown` while `R` needs none of `Banned`, else a type no handler satisfies, so a public action cannot read what the middleware provides. */
export type NoneOf<R, Banned> = [Extract<R, Banned>] extends [never]
  ? unknown
  : {
      readonly "a public action skips the middleware, so it cannot use a service the middleware provides": true;
    };

type Listed<T> = T extends readonly ErrorClass[] ? T : readonly [T];

/**
 * Declare a middleware: it runs once per call, after the input is checked,
 * resolves a value from the request, and provides it as a service to the
 * guard, the handler and everything they call. The service's actions get it
 * with `Brick.Service(name, { middleware: [...] })`; a `public: true` action
 * skips it, so it cannot read the service.
 *
 * `resolve` fails with the errors `error` lists (and the standard ones)
 * to refuse the call: `Unauthorized` answers 401.
 *
 * `identity` maps the value to the `{ id, label?, tenant? }` Brick uses for the
 * audit log, `per: "actor"` rate limits and `CurrentIdentity`.
 *
 * Several middleware run in order, and a later `resolve` may read what an
 * earlier one provides.
 *
 * @example
 * class Actor extends Context.Service<Actor, { id: string; email: string }>()("app/Actor") {}
 * export const Authenticated = Brick.Middleware({
 *   provides: Actor,
 *   error: Unauthorized,
 *   resolve: ({ request }) => readSession(request),
 *   identity: (actor) => ({ id: actor.id, label: actor.email }),
 * });
 * const app = Brick.Service("app", { middleware: [Authenticated] });
 */
export function Middleware<
  Id,
  A,
  const TError extends ErrorClass | ErrorClasses = readonly [],
  E = never,
  R = never,
  G extends Yielded = never,
>(config: {
  readonly provides: Context.Service<Id, A>;
  readonly error?: TError;
  readonly resolve: (params: {
    request: Request;
  }) => Handled<A, E, R, G> & ErrorCheck<E | Effect.Error<G>, Listed<TError>>;
  readonly identity?: (value: A) => Identity | null | undefined;
}): Middleware<Id, A, R | Effect.Services<G>> {
  refuseIgnored("middleware", `Middleware '${config.provides.key}'`, config);
  const resolve = handler(`${config.provides.key}.resolve`, config.resolve);
  const error = config.error;
  return {
    provides: config.provides,
    error: error === undefined ? [] : Array.isArray(error) ? error : [error],
    resolve: (request) => resolve({ request }),
    identity: config.identity,
  };
}

/** Which middleware provided each service the running call holds, and what, by service key in the order provided, so an in-process call keeps only what its own middleware provided. */
const Provenance = Context.Reference<
  ReadonlyMap<string, { by: AnyMiddleware; value: unknown }>
>("@brickkit/core/Provenance", { defaultValue: () => new Map() });

/**
 * Resolves what `list` provides, in order, into a context of just those
 * services, plus `CurrentIdentity` when a middleware declared an identity.
 * With `fromRequest`, every middleware resolves from `request`. Without it (an
 * in-process call), a value is kept only when this same middleware provided it
 * (a call from the service's own actions), or when the caller provided it by
 * hand (a test, a system actor). A value another middleware provided under the
 * same service is resolved again, so a stricter middleware is never skipped. So
 * is one that came after a value that has changed since, as it may be made from
 * the old one: the team of an actor whom the caller replaced.
 */
export const resolveAll = (
  service: string,
  list: readonly AnyMiddleware[],
  request: Request,
  fromRequest: boolean,
): Effect.Effect<Context.Context<never>, unknown, any> =>
  fromRequest
    ? resolveFresh(service, list, request)
    : resolveReusing(service, list, request);

/** Of the identities the middleware found: a later one without an identity does not erase an earlier one. */
const nextIdentity = (
  service: string,
  middleware: AnyMiddleware,
  value: unknown,
  before: Identity | null | undefined,
): Identity | null | undefined => {
  if (!middleware.identity) return before;
  const found = identityOf(service, middleware.identity(value));
  return found !== null || before === undefined ? found : before;
};

/** `resolveAll` for a request, which holds nothing to reuse. */
const resolveFresh = (
  service: string,
  list: readonly AnyMiddleware[],
  request: Request,
): Effect.Effect<Context.Context<never>, unknown, any> =>
  Effect.withFiber((fiber) => {
    const provenance = new Map(Context.get(fiber.context, Provenance));
    const from = (
      at: number,
      provided: Context.Context<never>,
      identity: Identity | null | undefined,
    ): Effect.Effect<Context.Context<never>, unknown, any> => {
      const next = list[at];
      if (!next) {
        const all = Context.add(provided, Provenance, provenance);
        return Effect.succeed(
          identity === undefined
            ? all
            : Context.add(all, CurrentIdentity, identity),
        );
      }
      const resolving = next.resolve(request);
      return Effect.flatMap(
        at ? Effect.provideContext(resolving, provided) : resolving,
        (value) => {
          provenance.set(next.provides.key, { by: next, value });
          return from(
            at + 1,
            Context.add(provided, next.provides, value),
            nextIdentity(service, next, value, identity),
          );
        },
      );
    };
    return from(0, Context.empty(), undefined);
  });

/** `resolveAll` for an in-process call. */
const resolveReusing = (
  service: string,
  list: readonly AnyMiddleware[],
  request: Request,
): Effect.Effect<Context.Context<never>, unknown, any> =>
  Effect.gen(function* () {
    const provenance = new Map(yield* Provenance);
    let provided: Context.Context<never> = Context.empty();
    // `undefined` while no middleware declared an identity: the caller's stays.
    let identity: Identity | null | undefined;
    /** Whether the caller replaced what a middleware provided. */
    const isReplaced = ({ by, value }: { by: AnyMiddleware; value: unknown }) =>
      Effect.map(
        Effect.serviceOption(by.provides),
        (now) => Option.isSome(now) && now.value !== value,
      );
    // Every service from the first changed one on, in the order provided.
    const stale = new Set<string>();
    for (const [key, entry] of provenance)
      if (stale.size || (yield* isReplaced(entry))) stale.add(key);
    let changed = false;
    for (const next of list) {
      const present = yield* Effect.serviceOption(next.provides);
      const mine = provenance.get(next.provides.key);
      const byHand =
        Option.isSome(present) &&
        (mine === undefined || mine.value !== present.value);
      const keep =
        Option.isSome(present) &&
        (byHand ||
          (mine?.by === next && !changed && !stale.has(next.provides.key)));
      const value = keep
        ? present.value
        : yield* Effect.provideContext(next.resolve(request), provided);
      // A value nobody held before made none of the later ones.
      if (byHand || (!keep && Option.isSome(present))) changed = true;
      provided = Context.add(provided, next.provides, value);
      provenance.set(next.provides.key, { by: next, value });
      identity = nextIdentity(service, next, value, identity);
    }
    provided = Context.add(provided, Provenance, provenance);
    return identity === undefined
      ? provided
      : Context.add(provided, CurrentIdentity, identity);
  });

/** Runs `effect` with what `list` provides: see `resolveAll`. */
export const withMiddleware =
  (
    service: string,
    list: readonly AnyMiddleware[],
    request: Request,
    fromRequest: boolean,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, any> =>
    Effect.flatMap(
      resolveAll(service, list, request, fromRequest),
      (provided) => Effect.provideContext(effect, provided),
    );
