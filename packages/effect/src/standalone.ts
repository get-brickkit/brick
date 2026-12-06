import type { ErrorClasses } from "./errors";
import { Effect } from "effect";
import {
  RESET_STAGES,
  createAction,
  stagesOf,
  type Action,
  type ActionConfig,
  type ActionContext,
  type ActionHost,
  type AnyAction,
  type AnyActionConfig,
  type AnySchema,
  type AuthorizedActionConfig,
} from "./action";
import { baseContext } from "./context";
import type { Yielded } from "./handler";
import type { ActionFeatures } from "./service";

const BOUND = Symbol.for("brickkit.effect.action.service");
type Bound = { service?: ActionHost };

/**
 * An action no service owns yet: it runs with a bare `ctx` until
 * `service.action(action)` (or `service.tool`) gives it the service's database,
 * context and identity. Its stages are built when it is first called.
 */
export function standaloneAction(config: AnyActionConfig): AnyAction {
  const bound: Bound = {};
  const host: ActionHost = {
    get name() {
      return bound.service?.name ?? "";
    },
    get hasIdentity() {
      return bound.service?.hasIdentity ?? false;
    },
    get storage() {
      return bound.service?.storage;
    },
    get database() {
      return bound.service?.database;
    },
    resolveContext: (call) =>
      bound.service
        ? bound.service.resolveContext(call)
        : Effect.succeed({ ...baseContext(call), user: call?.user ?? null }),
  };
  const action = createAction(host, config, true);
  Object.defineProperties(action, {
    serviceName: { get: () => host.name, enumerable: true },
    [BOUND]: { value: bound },
  });
  return action;
}

/** Whether `standaloneAction` made it, so a service has to take it. */
export const isStandalone = (action: object): boolean => BOUND in action;

/**
 * Gives a standalone action the service it runs under.
 *
 * @throws When another service has it, or the service cannot run it (a rate limit per `"actor"` without an `identity`).
 */
export function bindAction(
  action: AnyAction,
  service: ActionHost,
  kind = "Action",
): void {
  const bound = (action as unknown as Record<symbol, Bound>)[BOUND]!;
  if (bound.service && bound.service !== service)
    throw new Error(
      `${kind} '${action.name}' is already registered on service '${bound.service.name}'`,
    );
  stagesOf(action.config as AnyActionConfig, service);
  bound.service = service;
  (action as unknown as Record<symbol, () => void>)[RESET_STAGES]!();
}

/**
 * Define an action outside a service, to register with `service.action(action)`
 * or to share between apps. It takes the same configuration as
 * `service.action`; until a service takes it, `ctx` is only the request fields
 * and `user`. Call it directly with `action.run(input, ctx)`.
 *
 * @example
 * export const getPage = defineAction({
 *   name: "get",
 *   method: "GET",
 *   input: Schema.Struct({ id: Schema.String }),
 *   output: Page,
 *   execute: ({ input, error }) => findPage(input.id).pipe(Effect.flatMap((page) => page ?? error.NOT_FOUND())),
 * });
 * pages.action(getPage);
 */
export function defineAction<
  TInput extends AnySchema | undefined = undefined,
  TOutput extends AnySchema | undefined = undefined,
  const TErrors extends ErrorClasses = readonly [],
  TCtx = ActionContext,
  A = never,
  E = never,
  R = never,
  RA = never,
  G extends Yielded = never,
  GA extends Yielded = never,
>(
  config: AuthorizedActionConfig<
    TInput,
    TOutput,
    TErrors,
    TCtx,
    A,
    E,
    R,
    RA,
    G,
    GA
  > &
    ActionFeatures<TInput, TOutput, TCtx>,
): Action<TInput, TOutput, TErrors, A, R | RA | Effect.Services<G | GA>>;
export function defineAction<
  TInput extends AnySchema | undefined = undefined,
  TOutput extends AnySchema | undefined = undefined,
  const TErrors extends ErrorClasses = readonly [],
  TCtx = ActionContext,
  A = never,
  E = never,
  R = never,
  G extends Yielded = never,
>(
  config: ActionConfig<TInput, TOutput, TErrors, TCtx, A, E, R, G> &
    ActionFeatures<TInput, TOutput, TCtx>,
): Action<TInput, TOutput, TErrors, A, R | Effect.Services<G>>;
export function defineAction(config: AnyActionConfig): AnyAction {
  return standaloneAction(config);
}
