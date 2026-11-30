/** Who a call comes from, as the audit log and `per: "actor"` rate limits see the service's `identity`. */
export interface Actor {
  /** Who: the rate-limit key and the audit actor. */
  readonly id: string;
  /** A display name for the audit log. */
  readonly label?: string;
  /** Which tenant: recorded in the audit log. */
  readonly tenant?: string;
}

/**
 * The actor of `user`, the value of the service's `identity`: `null` for no
 * user.
 *
 * @throws When the user is not an object with a non-empty string `id`, and optional string `label` and `tenant`.
 */
export function actorOf(service: string, user: unknown): Actor | null {
  if (user === null || user === undefined) return null;
  const { id, label, tenant } = user as Partial<Actor>;
  if (
    typeof id !== "string" ||
    !id ||
    (label !== undefined && typeof label !== "string") ||
    (tenant !== undefined && typeof tenant !== "string")
  )
    throw new Error(
      `Service "${service}": identity must return { id: string, label?: string, tenant?: string } with a non-empty id, or null, to rate limit per "actor" or record an audit log`,
    );
  return {
    id,
    ...(label !== undefined && { label }),
    ...(tenant !== undefined && { tenant }),
  };
}
