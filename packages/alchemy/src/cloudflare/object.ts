import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type { Effect, Scope } from "effect";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";

type AsRemote<TShape> = {
  readonly [K in Exclude<keyof TShape, "fetch">]: TShape[K] extends (
    ...args: infer A
  ) => Effect.Effect<infer T, any, any>
    ? (...args: A) => Effect.Effect<T, unknown, RuntimeContext>
    : never;
};

/** A Durable Object class as its callers see it. */
export interface Objects<TShape> {
  getByName(name: string): AsRemote<TShape> & {
    fetch(
      request: HttpServerRequest.HttpServerRequest,
    ): Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      unknown,
      RuntimeContext | Scope.Scope
    >;
  };
}

/**
 * Declares a Durable Object on the Worker: `declare` runs at deploy as well, and
 * the effect it gives runs once per object. Alchemy types this form for one stage only.
 */
export const declareObject = <TShape>(
  name: string,
  declare: Effect.Effect<
    Effect.Effect<TShape, never, RuntimeContext | Scope.Scope>,
    never,
    Cloudflare.DurableObjectState
  >,
) =>
  Cloudflare.DurableObject(name, declare as never) as unknown as Effect.Effect<
    Objects<TShape>,
    never,
    Cloudflare.Worker
  >;
