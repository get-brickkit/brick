/*
 * The dashboard's addresses: `#/requests/<traceId>`, `#/docs/guide/setup`,
 * `#/x/<page>/…`. The route table is the one place they are written; every
 * link is built with `AppRoute.<Name>.href(...)`.
 */
import { Route } from "@effect/ui";
import { Option, Schema } from "effect";
import type { ViewName } from "../src/dashboard-protocol";

export const AppRoute = Route.union({
  Requests: Route.make("/requests"),
  Request: Route.make("/requests/:traceId", {
    params: { traceId: Schema.String },
  }),
  Logs: Route.make("/logs"),
  Overview: Route.make("/overview"),
  Apis: Route.make("/apis"),
  ApiPath: Route.make("/apis/*"),
  Docs: Route.make("/docs"),
  DocsPath: Route.make("/docs/*"),
  Workflows: Route.make("/workflows"),
  Workflow: Route.make("/workflows/:runId", {
    params: { runId: Schema.String },
  }),
  Schedules: Route.make("/schedules"),
  Errors: Route.make("/errors"),
  Reloads: Route.make("/reloads"),
  /** An extension's page, `#/x/<id>`; anything after the id is its `path`. */
  Extension: Route.make("/x/:page", { params: { page: Schema.String } }),
  ExtensionPath: Route.make("/x/:page/*", { params: { page: Schema.String } }),
  /** Anything else, including the empty address and old links. */
  NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;

/**
 * The address to start from. The router cannot mount on one it does not parse,
 * and a hand-typed `%` that starts no escape (`#/docs/100%/done`) is one; the
 * stray `%` is written as `%25`, and an address that still does not parse is
 * dropped, which lands on Requests like any unknown address.
 */
export const readableHash = (hash: string): string => {
  const fixed = hash.replace(/%(?![0-9a-f]{2})/gi, "%25");
  return Option.isSome(AppRoute.parse(fixed.replace(/^#/, "") || "/"))
    ? fixed
    : "";
};

/** The built-in view a route shows; `x` for an extension's page. */
export type View = ViewName | "x";

const VIEW_OF: Record<AppRoute["_tag"], View> = {
  Requests: "requests",
  Request: "requests",
  Logs: "logs",
  Overview: "overview",
  Apis: "apis",
  ApiPath: "apis",
  Docs: "docs",
  DocsPath: "docs",
  Workflows: "workflows",
  Workflow: "workflows",
  Schedules: "schedules",
  Errors: "errors",
  Reloads: "reloads",
  Extension: "x",
  ExtensionPath: "x",
  // An address that is not a view lands on Requests.
  NotFound: "requests",
};

export const viewOf = (route: AppRoute): View => VIEW_OF[route._tag];

/** The segments after a view's name, as written (`apis/<document>/<method>/<path>`). */
export const pathOf = (route: AppRoute): string[] => {
  const rest = (route.params as { "*"?: string })["*"];
  return rest ? rest.split("/").filter(Boolean) : [];
};

/** The address of a built-in view. */
export const viewHref = (view: ViewName): string => {
  switch (view) {
    case "requests":
      return AppRoute.Requests.href();
    case "logs":
      return AppRoute.Logs.href();
    case "overview":
      return AppRoute.Overview.href();
    case "apis":
      return AppRoute.Apis.href();
    case "docs":
      return AppRoute.Docs.href();
    case "workflows":
      return AppRoute.Workflows.href();
    case "schedules":
      return AppRoute.Schedules.href();
    case "errors":
      return AppRoute.Errors.href();
    case "reloads":
      return AppRoute.Reloads.href();
  }
};
