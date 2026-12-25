import type { AnyAction } from "./action";
import {
  actionMeta,
  type ActionAccessInfo,
  type ActionAccessPolicy,
} from "./action-meta";

export type { ActionAccessInfo, ActionAccessPolicy };

/**
 * Record how an action is protected, for tools that cannot read it from the
 * configuration: `crud` enforces access inside `execute`, so the
 * action has no `guard` to find. Introspection and the dashboard read what
 * is recorded here.
 *
 * @param action - The action to describe.
 * @param info - Whether it checks authorization and whether it scopes queries,
 * and the resulting policy.
 */
export function setActionAccess(action: object, info: ActionAccessInfo): void {
  actionMeta(action).access = {
    hasAuthorize: info.hasAuthorize,
    hasScope: info.hasScope,
    policy: info.policy,
  };
}

/**
 * How an action is protected: `"public"` when nothing checks the caller,
 * `"authorized"` when a `guard` or the service's middleware does, and `"scoped"` when the action also
 * limits what rows the caller can reach. It reads what a plugin recorded with
 * `setActionAccess`, else the action's own `guard` or middleware, and keeps the policy
 * consistent with the flags.
 *
 * @param action - An action, or any object a plugin described.
 * @returns `hasAuthorize`, `hasScope`, and `policy`.
 */
export function getActionAccess(action: AnyAction | object): ActionAccessInfo {
  const meta = actionMeta(action).access;
  const hasAuthorize =
    (action as Partial<AnyAction>).guarded === true ||
    meta?.hasAuthorize === true;
  const hasScope = meta?.hasScope === true;
  // The policy always agrees with the effective flags.
  const policy = !hasAuthorize
    ? "public"
    : hasScope && meta?.policy !== "authorized"
      ? "scoped"
      : "authorized";
  return { hasAuthorize, hasScope, policy };
}

/**
 * Say how the audit log records an action a plugin owns: `"inline"` when the
 * plugin writes in its own transaction and records the write there with a
 * host hook, `"none"` when it never writes. Without this, an action that is not
 * a `GET` is recorded after it runs, as a plain action is. An action with
 * `audit: false` stays unrecorded either way.
 */
export function setActionAudit(action: object, mode: "inline" | "none"): void {
  actionMeta(action).audit = mode;
}
