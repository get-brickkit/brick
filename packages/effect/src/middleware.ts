import { Effect, Option, type Context } from "effect";
import { CurrentIdentity, identityOf, type Identity } from "./actor";
import type { ErrorCheck, ErrorClass, ErrorClasses } from "./errors";
import { handler, type Handled, type Yielded } from "./handler";

/** What `middleware` returns: it resolves the caller from the request and provides it as a service. */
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
  M[number] extends infer X
    ? X extends Middleware<infer Id, any, any>
      ? Id
      : never
    : never;

/** What a list of middleware needs of the app's layer: what each `resolve` requires, less what an earlier one provides. */
export type Needed<M extends readonly AnyMiddleware[]> = Exclude<
  M[number] extends infer X
    ? X extends Middleware<any, any, infer R>
      ? R
      : never
    : never,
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
 * Declare a middleware: it runs once per call, before the input is checked,
 * resolves a value from the request, and provides it as a service to the
 * guard, the handler and everything they call. The service's actions get it
 * with `defineService(name, { middleware: [...] })`; a `public: true` action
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
 * export const Authenticated = middleware({
 *   provides: Actor,
 *   error: Unauthorized,
 *   resolve: ({ request }) => readSession(request),
 *   identity: (actor) => ({ id: actor.id, label: actor.email }),
 * });
 * const app = defineService("app", { middleware: [Authenticated] });
 */
export function middleware<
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
  const resolve = handler(`${config.provides.key}.resolve`, config.resolve);
  const error = config.error;
  return {
    provides: config.provides,
    error: (error === undefined
      ? []
      : Array.isArray(error)
        ? error
        : [error]) as ErrorClasses,
    resolve: (request) => resolve({ request }) as never,
    identity: config.identity,
  };
}

/**
 * Runs `effect` with what `list` provides. With `fromRequest`, every middleware
 * resolves from `request`. Without it (an in-process call), a value the caller
 * already provided is kept, and only a missing one is resolved.
 */
export const withMiddleware =
  (
    service: string,
    list: readonly AnyMiddleware[],
    request: Request,
    fromRequest: boolean,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, any> => {
    const from = (index: number): Effect.Effect<A, unknown, any> => {
      const next = list[index];
      if (!next) return effect;
      return Effect.gen(function* () {
        const present = fromRequest
          ? Option.none()
          : yield* Effect.serviceOption(next.provides);
        const value = Option.isSome(present)
          ? present.value
          : yield* next.resolve(request);
        const identity = next.identity
          ? identityOf(service, next.identity(value))
          : undefined;
        const inner = from(index + 1).pipe(
          Effect.provideService(next.provides, value),
        );
        return yield* identity === undefined
          ? inner
          : inner.pipe(Effect.provideService(CurrentIdentity, identity));
      });
    };
    return from(0);
  };
