import type { Effect } from "effect";

/** A drizzle query on an untyped `db`, as the Effect it is. */
export const query = <A = unknown>(builder: unknown) =>
  builder as Effect.Effect<A, unknown>;
