import { Context } from "effect";

export const ROLES = ["api", "worker", "all"] as const;

/**
 * What a process does. `api` serves HTTP and only records events; `worker`
 * runs what happens in the background (event delivery, schedules, workflow
 * recovery, `background` layers) and serves no HTTP; `all` does both.
 */
export type Role = (typeof ROLES)[number];

/** The role the running app has, as a service. Absent outside `Brick.App()`, which means `all`. */
export class ProcessRole extends Context.Service<ProcessRole, Role>()(
  "@brickkit/core/ProcessRole",
) {}

/**
 * The role of this process: `BRICK_ROLE`, else `option`, else `all`.
 *
 * @throws When the value is not one of `api`, `worker` or `all`.
 */
export function resolveRole(
  option: Role | undefined,
  env: string | undefined = process.env.BRICK_ROLE,
): Role {
  const fromEnv = env?.trim();
  const value = fromEnv || option || "all";
  if (!(ROLES as readonly string[]).includes(value))
    throw new Error(
      `Brick: the role must be one of ${ROLES.join(", ")} (got '${value}'${fromEnv ? " from BRICK_ROLE" : ""}).`,
    );
  return value as Role;
}
