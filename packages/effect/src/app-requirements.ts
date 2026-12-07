import type { Layer } from "effect";
import type { Action, AnyAction } from "./action";
import type { BackgroundScope } from "./background";
import type { DatabaseService } from "./db";
import type { Events } from "./events/hub";
import type { AnyMiddleware, Provided } from "./middleware";
import type { ProcessRole } from "./role";
import type { AppStorage } from "./storage";
import type { Telemetry } from "./telemetry";

/** The services Brick provides to every app, so the app's layer need not. */
export type Infrastructure =
  | DatabaseService<any>
  | ProcessRole
  | BackgroundScope
  | AppStorage
  | Events
  | Telemetry;

type IsAny<T> = 0 extends 1 & T ? true : false;

type WithMiddleware = readonly { readonly middleware: any }[];

/** What a layer provides: its `ROut`. */
export type LayerOut<L> =
  L extends Layer.Layer<infer Out, any, any> ? Out : never;

/** What running the listed actions needs: the `R` of each, which includes what its service's middleware provides. */
export type RequirementsOf<A extends readonly AnyAction[]> =
  A[number] extends infer X
    ? X extends Action<any, any, any, any, infer R>
      ? R
      : never
    : never;

/** What the services' middleware provides to their actions, so the layer need not. */
export type ProvidedBy<S extends WithMiddleware> = S[number] extends infer X
  ? X extends { readonly middleware: infer M extends readonly AnyMiddleware[] }
    ? Provided<M>
    : never
  : never;

/** The services the actions need that neither the layer, Brick nor a middleware provides. `never` for a list that is not typed. */
export type MissingFromLayer<
  S extends WithMiddleware,
  A extends readonly AnyAction[],
  L,
> =
  IsAny<RequirementsOf<A>> extends true
    ? never
    : Exclude<RequirementsOf<A>, LayerOut<L> | Infrastructure | ProvidedBy<S>>;

/**
 * Intersected with the options of `brick`: nothing when the layer provides
 * what the listed actions need, else a `layer` whose type names the missing services.
 */
export type LayerCheck<
  S extends WithMiddleware,
  A extends readonly AnyAction[],
  L,
> = [MissingFromLayer<S, A, L>] extends [never]
  ? unknown
  : {
      readonly layer: {
        readonly "the layer does not provide a service the actions need": MissingFromLayer<
          S,
          A,
          L
        >;
      };
    };
