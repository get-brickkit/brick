import { Context } from "effect";

/** Who a call comes from, as the audit log, `per: "actor"` rate limits and file storage tenancy see it. A middleware's `identity` maps the app's own actor to it. */
export interface Identity {
  /** Who: the rate-limit key and the audit actor. */
  readonly id: string;
  /** A display name for the audit log. */
  readonly label?: string;
  /** Which tenant: recorded in the audit log. */
  readonly tenant?: string;
}

/**
 * The identity of the running call, read with `yield*`: `null` before a
 * middleware with an `identity` has run, in a public action, and where no
 * actor was provided. Use it for what Brick keys by caller, such as
 * `files.in((yield* CurrentIdentity)!.tenant!)`.
 */
export const CurrentIdentity = Context.Reference<Identity | null>(
  "@brickkit/effect/CurrentIdentity",
  { defaultValue: () => null },
);

/**
 * The identity of `value`, as a middleware's `identity` returned it: `null` for none.
 *
 * @throws When it is not an object with a non-empty string `id`, and optional string `label` and `tenant`.
 */
export function identityOf(service: string, value: unknown): Identity | null {
  if (value === null || value === undefined) return null;
  const { id, label, tenant } = value as Partial<Identity>;
  if (
    typeof id !== "string" ||
    !id ||
    (label !== undefined && typeof label !== "string") ||
    (tenant !== undefined && typeof tenant !== "string")
  )
    throw new Error(
      `Service "${service}": a middleware's identity must return { id: string, label?: string, tenant?: string } with a non-empty id, or null, to rate limit per "actor" or record an audit log`,
    );
  return {
    id,
    ...(label !== undefined && { label }),
    ...(tenant !== undefined && { tenant }),
  };
}
