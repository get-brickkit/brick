import type { Layer } from "effect";
import type { AnyAction } from "./action";
import type { BackgroundScope } from "./background";
import type { DatabaseService } from "./db";
import type { Events } from "./events/hub";
import type { Via, ViaOf } from "./middleware";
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
 * Intersected with the options of `brick`: nothing when the layer provides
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
