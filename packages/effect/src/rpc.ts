import { Effect } from "effect";
import type { AnyAction } from "./action";
import type { CallContext } from "./context";
import type { StandardError, TaggedFailure } from "./errors";
import { carryClientRequest } from "./rate-limit";
import { getGlobalRegistry } from "./registry";
import { getPluginActionRoute } from "./plugin";

/** The actions of a service by name, with a resource's actions under the resource's name: what `useService` is typed from. */
export type ServiceActions = {
  readonly [name: string]: AnyAction | ServiceActions;
};

/**
 * What `useService` returns: the service's actions as methods that return
 * Effects. Each takes its input, then an optional call context.
 */
export type ServiceClient<T> = {
  readonly [K in keyof T]: T[K] extends AnyAction
    ? T[K]["run"]
    : ServiceClient<T[K]>;
};

/**
 * The contract of each service by name, which types `useService(service)`. The
 * generated contract (`_brick/contract.ts`, which `brick dev` and `brick gen
 * client` keep current) fills it in; nothing needs to be written by hand.
 */
export interface BrickServices {}

/**
 * What a contract action fails with: the standard errors, and a `TaggedFailure`
 * when it declares errors of its own. The contract holds their codes, not their
 * classes, so name the actions (`useService<{ ship: typeof ship }>`) for the exact union.
 */
type ContractFailure<Types> =
  | StandardError
  | (Types extends { errors: infer Declared }
      ? {} extends Declared
        ? never
        : TaggedFailure
      : never);

type ContractCaller<Types> = Types extends { input: infer I; output: infer O }
  ? undefined extends I
    ? (input?: I, ctx?: CallContext) => Effect.Effect<O, ContractFailure<Types>>
    : (input: I, ctx?: CallContext) => Effect.Effect<O, ContractFailure<Types>>
  : never;

/**
 * What `useService(service)` returns once the contract describes the service:
 * its actions as methods that return Effects, a resource's actions under the
 * resource's name. Sockets are left out.
 */
export type ContractServiceClient<T> = {
  readonly [
    K in keyof T as T[K] extends { kind: "socket" } ? never : K
  ]: T[K] extends { kind: "action"; __types?: infer Types }
    ? ContractCaller<NonNullable<Types>>
    : ContractServiceClient<T[K]>;
};

/** What `useService` returns while it is not told the service's actions: anything goes, and nothing is checked. */
export type UntypedServiceClient = { readonly [name: string]: any };

/** What `useService` takes beside the service. */
export interface ProxyOptions {
  /** The name of the calling service. It becomes `ctx.caller` in the target and cannot be spoofed: a `caller` given in `context` or per call is ignored. */
  from?: string;
  /** Defaults for every call. A per-call context is merged over it. */
  context?: CallContext;
}

/**
 * Call another service's actions in-process, as Effects. Each action is a
 * method, and a resource's actions sit under the resource's name:
 * `billing.charge(input)`, `billing.invoice.list()`.
 *
 * A call runs through the target's own validation, middleware and guard, with
 * the target's database (never the caller's), and shows as an `rpc` span in
 * the trace. A service the caller's actor also belongs to is called with it;
 * another resolves its own middleware from a request-less call. Trace ids and
 * client address carry over.
 *
 * `useService(service)` is typed from the app's generated contract
 * (`_brick/contract.ts`, which `brick dev` and `brick gen client` keep
 * current), as in `@brickkit/core`: renaming an action or changing its input
 * is a compile error at every caller. Until the contract describes the
 * service, the client is untyped. To type the methods without the contract,
 * name the actions: `useService<{ charge: typeof charge }>(billing)`.
 *
 * A service that is not registered, or an action it does not have, is a
 * defect when the Effect runs.
 *
 * @param service - The service to call, as `defineService` returned it.
 * @param options - `from` (the calling service's name, which becomes
 * `ctx.caller` in the target) and `context` (defaults for every call).
 * @example
 * const billing = useService(billingService, { from: "orders" });
 * const receipt = yield* billing.charge({ orderId, amountCents });
 */
export function useService<const N extends string = string>(
  service: { readonly name: N },
  options?: ProxyOptions,
): N extends keyof BrickServices
  ? ContractServiceClient<BrickServices[N]>
  : UntypedServiceClient;
export function useService<T extends ServiceActions>(
  service: { readonly name: string },
  options?: ProxyOptions,
): ServiceClient<T>;
export function useService(
  service: { readonly name: string },
  options: ProxyOptions = {},
): any {
  return serviceRef(service.name, options, []);
}

function serviceRef(
  serviceName: string,
  options: ProxyOptions,
  path: readonly string[],
): any {
  return new Proxy(function () {}, {
    get(_, key) {
      // Only string keys name actions; `then` stays unset so the client is not a promise.
      if (typeof key !== "string" || key === "then") return undefined;
      return serviceRef(serviceName, options, [...path, key]);
    },
    apply(_, __, [payload, callCtx]) {
      const name = path.join(".");
      return Effect.suspend(() => {
        const service = getGlobalRegistry().get(serviceName);
        if (!service)
          return Effect.die(
            new Error(
              `[Brick RPC] Service '${serviceName}' is not registered in the local runtime.`,
            ),
          );
        const clientPath = [serviceName, ...path].join(".");
        const action =
          service.getAction(name) ??
          // Plugin actions (CRUD) are found by the path the typed client uses.
          service
            .listActions()
            .find(
              (item) =>
                (getPluginActionRoute(item) || undefined)?.clientPath?.join(
                  ".",
                ) === clientPath,
            );
        return action
          ? action.execute({
              input: payload,
              ctx: createRpcEnvelope(options.from, options.context, callCtx),
            })
          : Effect.die(
              new Error(
                `[Brick RPC] Action '${name}' does not exist on service '${serviceName}'.`,
              ),
            );
      });
    },
  });
}

/** What of a call context crosses to the target: the trace ids and the client. Never the caller's `db` or request. */
const envelopeOf = (context?: CallContext): CallContext => {
  if (!context) return {};
  const envelope: Record<string, unknown> = {};
  for (const key of ["caller", "traceId", "requestId", "dashboard"] as const)
    if (context[key] !== undefined) envelope[key] = context[key];
  carryClientRequest(envelope, context);
  return envelope as CallContext;
};

/**
 * The trusted context of a call through `useService`. When `from` is given it
 * always sets `caller`; any `caller` in `defaultContext` or `callContext` is
 * ignored. Without `from`, a `caller` passed in still goes through; otherwise
 * `caller` stays unset (never the target service).
 */
export function createRpcEnvelope(
  from: string | undefined,
  defaultContext?: CallContext,
  callContext?: CallContext,
): CallContext {
  const envelope = {
    ...envelopeOf(defaultContext),
    ...envelopeOf(callContext),
  } as { caller?: string };
  if (from !== undefined) envelope.caller = from;
  return envelope as CallContext;
}
