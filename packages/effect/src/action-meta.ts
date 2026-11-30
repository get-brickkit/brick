import type { HttpMethod } from "./action";

/** Where a plugin mounted one of its actions. */
export interface PluginRouteBinding {
  /** The plugin's name (`@brickkit/crud`). Kept apart from the action's public name. */
  plugin: string;
  service: string;
  resource?: string | undefined;
  path: string;
  method: HttpMethod;
  scope: "app" | "service" | "resource";
  enabled: boolean;
  /** The action's path in the plugin's returned API, for the typed client. */
  clientPath?: string[];
}

/** How an action is protected: nothing checks the caller, `authorize` does, or it also limits the rows. */
export type ActionAccessPolicy = "public" | "authorized" | "scoped";

/** What `getActionAccess` says of an action. */
export interface ActionAccessInfo {
  hasAuthorize: boolean;
  hasScope: boolean;
  policy: ActionAccessPolicy;
}

/** What a resource knows of an action it owns (`resource.action`, `resource.command`). */
export interface ResourceActionInfo {
  /** The resource's name. */
  readonly resource: string;
  /** The name the action was declared with, without the resource: `ship`. */
  readonly name: string;
  /** Whether it works on one record (`/:id/<name>`). */
  readonly record: boolean;
  /** Which rows a record action may load, when its resource has no `crud`. */
  readonly access?: unknown;
}

/** What Brick knows about an action besides its config. */
export interface ActionMeta {
  /** Set when a resource declared the action with `resource.action` or `resource.command`. */
  resourceAction?: ResourceActionInfo;
  /** Set when a plugin registered the action. */
  route?: PluginRouteBinding;
  /** How the action is protected, when a plugin checks access inside `execute`. */
  access?: ActionAccessInfo;
  /** How the audit log records the action, when a plugin says so with `setActionAudit`. */
  audit?: "inline" | "none";
  /** The deps of the plugin install that created the action, and when they were bound. */
  deps?: { values: Readonly<Record<string, unknown>>; at: number };
}

/** The slot of an action's `ActionMeta`. Process-global, so a second copy of this package reads what the first wrote. */
export const ACTION_META: unique symbol = Symbol.for(
  "brickkit.effect.action.meta",
);

/** An action's metadata, created empty on first use. */
export function actionMeta(action: object): ActionMeta {
  return ((action as { [ACTION_META]?: ActionMeta })[ACTION_META] ??= {});
}
