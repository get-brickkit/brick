import type { Effect, Layer, Scope } from "effect";
import type { HttpRouter, HttpServerRequest } from "effect/http";
import type { WorkflowEngine } from "effect/workflow";
import type { AnyAction } from "./action";
import type { BackgroundScope } from "./background";
import type { DatabaseService } from "./db";
import type { Events } from "./events/hub";
import type { FilesIn } from "./files";
import type { EndpointDefinition } from "./endpoints";
import type { Run } from "./handler";
import type { AnyMiddleware, Needed, Provided, Via, ViaOf } from "./middleware";
import type { ProcessRole } from "./role";
import type { AnyService } from "./service";
import type { AppStorage } from "./storage";
import type { Telemetry } from "./telemetry";

/** The services Brick provides to every app, so the app's layer need not. */
export type Infrastructure =
  | DatabaseService<any>
  | ProcessRole
  | BackgroundScope
  | AppStorage
  | FilesIn<any>
  | Events
  | Telemetry;

type IsAny<T> = 0 extends 1 & T ? true : false;

/** What a layer provides: its `ROut`. */
export type LayerOut<L> =
  L extends Layer.Layer<infer Out, any, any> ? Out : never;

/**
 * What one action needs of the layer: its requirements, less what its own
 * service's middleware provides. An action whose requirements are not known
 * (`any`, `unknown`) needs nothing here, so one such action does not hide the
 * others' missing services.
 */
type NeededBy<R> =
  IsAny<R> extends true
    ? never
    : unknown extends R
      ? never
      : Exclude<R, Via<any> | ViaOf<R>>;

/** What running the listed actions needs of the layer, action by action. */
export type RequirementsOf<A extends readonly AnyAction[]> =
  A[number] extends infer X
    ? X extends { readonly "~requires"?: infer R }
      ? NeededBy<Exclude<R, undefined>>
      : never
    : never;

/** The services the actions need that neither the layer, Brick nor the action's own middleware provides. */
export type MissingFromLayer<A extends readonly AnyAction[], L> = Exclude<
  RequirementsOf<A>,
  LayerOut<L> | Infrastructure
>;

/**
 * Intersected with the options of `Brick.App`: nothing when the layer provides
 * what the listed actions need, else a `layer` whose type names the missing services.
 */
export type LayerCheck<A extends readonly AnyAction[], L> = [
  MissingFromLayer<A, L>,
] extends [never]
  ? unknown
  : {
      readonly layer: {
        readonly "the layer does not provide a service the actions need": MissingFromLayer<
          A,
          L
        >;
      };
    };

/** The services the services' `uses` name, and what their middleware needs. A service without `uses` names none. */
type UsesOf<S extends readonly AnyService[]> = S[number] extends infer X
  ? X extends { readonly "~uses"?: infer U }
    ? NeededBy<Exclude<U, undefined>>
    : never
  : never;

/** The services the services' `uses` name that neither the layer nor Brick provides. */
export type MissingUses<S extends readonly AnyService[], L> = Exclude<
  UsesOf<S>,
  LayerOut<L> | Infrastructure
>;

/** The Postgres clients and file drivers that the services' databases without a URL and files without a driver need. */
type ClientsOf<S extends readonly AnyService[]> = S[number] extends infer X
  ? X extends { readonly "~client"?: infer C }
    ? NeededBy<Exclude<C, undefined>>
    : never
  : never;

/** What the request of an endpoint brings, beside the app's services. */
type RequestServices =
  | Scope.Scope
  | HttpServerRequest.HttpServerRequest
  | HttpServerRequest.ParsedSearchParams
  | HttpRouter.RouteContext;

/** What an endpoint needs of the layer: what its handler needs less what its middleware provides, and what the middleware needs. */
type NeededByEndpoint<R, M extends readonly AnyMiddleware[]> = Exclude<
  NeededBy<Exclude<R, Provided<M>>> | NeededBy<Needed<M>>,
  RequestServices
>;

type MiddlewareOf<T> = T extends {
  readonly middleware: infer M extends readonly AnyMiddleware[];
}
  ? M
  : readonly [];

/** What one endpoint of a literal array needs of the layer. */
type EndpointNeeds<T> = T extends {
  readonly handler: (...args: any) => infer H;
}
  ? NeededByEndpoint<Effect.Services<Run<H>>, MiddlewareOf<T>>
  : never;

type Unmet<Missing> = [Missing] extends [never]
  ? unknown
  : {
      readonly "add the middleware that provides this to the endpoint's `middleware`, or provide it in the app's `layer`": Missing;
    };

/** Intersected with the argument of `app.endpoint()`: nothing when the endpoint's middleware, the app (`TProvided`) and Brick provide what it needs. */
export type EndpointCheck<
  R,
  M extends readonly AnyMiddleware[],
  TProvided,
> = Unmet<Exclude<NeededByEndpoint<R, M>, TProvided | Infrastructure>>;

/** `EndpointCheck` for each of `Brick.App({ endpoints })`, and no unknown option: with a typo in `middleware` the endpoint would be open to anyone. Without a layer, `StillNeeded` carries what they need. */
export type EndpointsCheck<T extends readonly EndpointDefinition[], L> = {
  readonly endpoints?: {
    readonly [K in keyof T]: {
      readonly [
        Unknown in Exclude<keyof T[K], keyof EndpointDefinition>
      ]: never;
    } & ([L] extends [undefined]
      ? unknown
      : Unmet<Exclude<EndpointNeeds<T[K]>, LayerOut<L> | Infrastructure>>);
  };
};

/** What a host must provide to an app of these services, checked against these actions: what Brick does not. */
export type NeededFromHost<
  S extends readonly AnyService[],
  A extends readonly AnyAction[],
  T extends readonly EndpointDefinition[] = readonly [],
> =
  | Exclude<
      UsesOf<S> | RequirementsOf<A> | EndpointNeeds<T[number]>,
      Infrastructure
    >
  | ClientsOf<S>;

/** What an app without a `layer`, or whose layer leaves out a Postgres client or a file driver, still needs before it can run. */
export type StillNeeded<
  S extends readonly AnyService[],
  A extends readonly AnyAction[],
  L,
  T extends readonly EndpointDefinition[] = readonly [],
> = [L] extends [undefined]
  ? NeededFromHost<S, A, T>
  : Exclude<ClientsOf<S>, LayerOut<L>>;

/** What a `layer` must provide. An app without one is not checked here: `StillNeeded` carries it. */
export type AppCheck<
  S extends readonly AnyService[],
  A extends readonly AnyAction[],
  L,
  T extends readonly EndpointDefinition[] = readonly [],
> = EndpointsCheck<T, L> &
  ([L] extends [undefined] ? unknown : LayerCheck<A, L> & UsesLayerCheck<S, L>);

/** `LayerCheck` for the services' `uses`. */
export type UsesLayerCheck<S extends readonly AnyService[], L> = [
  MissingUses<S, L>,
] extends [never]
  ? unknown
  : {
      readonly layer: {
        readonly "the layer does not provide a service in a service's `uses`": MissingUses<
          S,
          L
        >;
      };
    };

type Unlisted<R, TListed> =
  IsAny<R> extends true
    ? never
    : unknown extends R
      ? never
      : Exclude<R, TListed | Infrastructure>;

/** The named files in `R` that are not in `TFiles`. */
type UnlistedFiles<R, TFiles> =
  IsAny<R> extends true
    ? never
    : unknown extends R
      ? never
      : Exclude<Extract<R, FilesIn<any>>, TFiles>;

/**
 * Intersected with a callback of a service's part: nothing when `TListed` and
 * Brick cover what the callback needs (`R`), and `TFiles` the files it uses, else
 * a type that names what they do not. `any` in `TListed` or `TFiles`, or an `R`
 * that is not known, checks nothing.
 */
export type UsesCheck<R, TListed, TFiles = any> = [
  Unlisted<R, TListed>,
] extends [never]
  ? [UnlistedFiles<R, TFiles>] extends [never]
    ? unknown
    : {
        readonly "add this to the service's `files`": UnlistedFiles<R, TFiles>;
      }
  : {
      readonly "add this to the service's `uses`": Unlisted<R, TListed>;
    };

/** `UsesCheck` for the `run` of a listener or a schedule, where no `uses` lists nothing. */
export type RunCheck<R, TUses, TFiles = any> = UsesCheck<
  R,
  IsAny<TUses> extends true ? never : TUses,
  TFiles
>;

/** `RunCheck` for a workflow, whose run is given its `WorkflowInstance`. */
export type WorkflowRunCheck<R, TUses, TFiles = any> = RunCheck<
  Exclude<R, WorkflowEngine.WorkflowInstance>,
  TUses,
  TFiles
>;
