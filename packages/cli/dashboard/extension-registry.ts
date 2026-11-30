import type { Component } from "@effect/ui";
import { Schema } from "effect";
import {
  hashHref,
  isExternalHref,
  VIEW_NAMES,
  type TraceSummary,
} from "../src/dashboard-protocol";
import type { IconNode } from "./icons";
import { splitAnchor } from "./docs-link";
import { pathOf, viewOf, type AppRoute, type View } from "./routes";

/*
 * A project's dashboard extension: what `defineDashboard` takes, and how its
 * pages and links join the built-in sidebar. Every piece an extension supplies
 * is an Effect UI component, built with `Html.component` from `@effect/ui/html`
 * and mounted by the dashboard where it belongs; there is no React. The merge
 * below is plain data, so it has tests of its own
 * (`../test/dashboard-extension.test.ts`).
 */

/** Where the dashboard is, as an extension sees it. */
export interface ContextRoute {
  /** `x` for an extension's page. */
  view: View;
  /** The extension page's id, for `x`. */
  page?: string;
  /** The request open in the Requests view. */
  traceId?: string;
  /** The segments after the view (after the page's id for `x`). */
  path: string[];
  /** The `#heading` after a docs page's path. */
  anchor?: string;
}

/** The route an extension sees: a docs page's `#heading` is its `anchor`, not part of the path. */
export function contextRoute(route: AppRoute): ContextRoute {
  const view = viewOf(route);
  const path = pathOf(route);
  const docs = view === "docs" ? splitAnchor(path) : undefined;
  return {
    view,
    path: docs ? docs.slugs : path,
    ...(docs?.anchor ? { anchor: docs.anchor } : {}),
    ...(route._tag === "Request" ? { traceId: route.params.traceId } : {}),
    ...(route._tag === "Extension" || route._tag === "ExtensionPath"
      ? { page: route.params.page }
      : {}),
  };
}

/** What every slot, page and drawer tab receives, as its props. */
export const SlotContext = Schema.Struct({
  /** Where the dashboard is: `#/x/queues/42` is `{ view: "x", page: "queues", path: ["42"] }`. */
  route: Schema.Struct({
    view: Schema.String,
    page: Schema.optionalKey(Schema.String),
    traceId: Schema.optionalKey(Schema.String),
    path: Schema.Array(Schema.String),
    anchor: Schema.optionalKey(Schema.String),
  }),
  /** The theme in effect, after following the system setting. */
  theme: Schema.Literals(["light", "dark"]),
  /** The read-only dashboard of `brick start`, not `brick dev`. */
  production: Schema.Boolean,
  /** The request open in the Requests view, when one is. */
  selectedRequestId: Schema.optionalKey(Schema.String),
});
export type SlotContext = typeof SlotContext.Type;

/** The props of a sidebar slot: the context and whether the sidebar shows labels. */
export const SidebarSlotContext = Schema.Struct({
  ...SlotContext.fields,
  /** Whether the sidebar shows labels, or only its icon rail. */
  expanded: Schema.Boolean,
});
export type SidebarSlotContext = typeof SidebarSlotContext.Type;

/** The props of a request drawer tab. */
export const DrawerTabContext = Schema.Struct({
  ...SlotContext.fields,
  /** The request the drawer shows; absent while its spans load. */
  request: Schema.optionalKey(
    Schema.declare(
      (value: unknown): value is TraceSummary =>
        typeof value === "object" && value !== null && "traceId" in value,
    ),
  ),
});
export type DrawerTabContext = typeof DrawerTabContext.Type;

/** The props of a page: the context and the address after the page's own. */
export const PageProps = Schema.Struct({
  ...SlotContext.fields,
  /** The address after the page's own: `#/x/queues/a/b` gives `["a", "b"]`. */
  path: Schema.Array(Schema.String),
});
export type PageProps = typeof PageProps.Type;

/**
 * An extension's component: an Effect UI component (`Html.component(...)`)
 * whose props are `Props`. Its other requirements are its own to provide
 * (`Component.provide`); the dashboard supplies the router, `HttpClient` and
 * the `DashboardProvider` it can read.
 */
export type ExtensionComponent<
  Props,
  Slots extends string = never,
> = Component.Mountable<Props, unknown, any, Slots>;

/** A tab of the request drawer, beside its own Details. */
export interface DrawerTab {
  id: string;
  label: string;
  component: ExtensionComponent<DrawerTabContext>;
}

/** The fixed places an extension can fill. */
export interface DashboardSlots {
  "topbar.start"?: ExtensionComponent<SlotContext>;
  "topbar.end"?: ExtensionComponent<SlotContext>;
  "sidebar.header"?: ExtensionComponent<SidebarSlotContext>;
  "sidebar.footer"?: ExtensionComponent<SidebarSlotContext>;
  "overview.top"?: ExtensionComponent<SlotContext>;
  "request.drawer.tabs"?: DrawerTab[];
}

export type SlotName = keyof DashboardSlots;

/** Where a page or link sits in the sidebar. */
export interface Placement {
  /** After this page: a built-in one (`"overview"`) or another extension page's id. */
  after?: string | undefined;
  /** Under this heading, below the built-in pages. `after` wins when both are set. */
  section?: string | undefined;
  /** Show it in the production dashboard of `brick start` too. */
  production?: boolean | undefined;
}

interface PageBase extends Placement {
  /** Its address is `#/x/<id>`: letters, digits and dashes. */
  id: string;
  label: string;
  /** A lucide icon: `import { Boxes } from "lucide"`. */
  icon?: IconNode;
}

export type ExtensionPage =
  | (PageBase & { component: ExtensionComponent<PageProps>; url?: undefined })
  /** A page shown in a frame. It cannot fill slots or follow the theme. */
  | (PageBase & { url: string; component?: undefined });

/** A sidebar link. One to another site opens in a new tab. */
export interface SidebarLink extends Placement {
  label: string;
  icon?: IconNode;
  href: string;
}

export interface DashboardExtension {
  /**
   * Wraps the whole dashboard: providers, analytics, feature flags. A
   * component with one slot, `children`, where the dashboard goes.
   */
  root?: ExtensionComponent<Record<string, never>, "children">;
  slots?: DashboardSlots;
  pages?: ExtensionPage[];
  sidebar?: SidebarLink[];
}

/** Declare the dashboard extension; the module's default export. */
export function defineDashboard<T extends DashboardExtension>(extension: T): T {
  return extension;
}

/**
 * The app's extension and its plugins' as one, in order: the app's comes
 * first and keeps its slots (drawer tabs add up), a page `mergeNav` would
 * throw on is skipped (bad or taken id, no or both of component and url, an
 * `after` that names no page), and a plugin's pages without a place go under a section named after
 * it. Roots are left to the caller, which nests them.
 */
export function mergeExtensions(
  parts: readonly {
    name: string;
    plugin: boolean;
    extension: DashboardExtension;
  }[],
): DashboardExtension {
  const pages: ExtensionPage[] = [];
  const sidebar: SidebarLink[] = [];
  const slots: Record<string, unknown> = {};
  for (const { name, plugin, extension } of parts) {
    for (const page of extension.pages ?? []) {
      const problem =
        typeof page.id !== "string" || !PAGE_ID.test(page.id)
          ? "must be letters, digits and dashes"
          : (VIEW_NAMES as readonly string[]).includes(page.id) ||
              pages.some((item) => item.id === page.id)
            ? "is taken"
            : !page.component === !page.url
              ? "needs a component or a url, not both"
              : undefined;
      if (problem) {
        console.error(
          `[Brick dashboard] Extension ${name}: page id ${String(page.id)} ${problem}; skipped.`,
        );
        continue;
      }
      pages.push(
        plugin && !page.after && !page.section
          ? { ...page, section: name }
          : page,
      );
    }
    sidebar.push(...(extension.sidebar ?? []));
    for (const [slot, value] of Object.entries(extension.slots ?? {})) {
      if (slot === "request.drawer.tabs")
        slots[slot] = [
          ...((slots[slot] as DrawerTab[]) ?? []),
          ...(value as DrawerTab[]),
        ];
      else if (!(slot in slots)) slots[slot] = value;
    }
  }
  // A page placed after a page that is none (or was skipped) would make
  // `mergeNav` throw; dropping one can orphan another, so repeat.
  const known = new Set<string>([
    ...VIEW_NAMES,
    ...sidebar.map((_, index) => `link:${index}`),
  ]);
  for (let size = -1; size !== pages.length;) {
    size = pages.length;
    const ids = new Set([...known, ...pages.map((page) => page.id)]);
    const at = pages.findIndex((page) => page.after && !ids.has(page.after));
    if (at >= 0) {
      console.error(
        `[Brick dashboard] Page ${pages[at]!.id} is placed after ${pages[at]!.after}, which is no page; skipped.`,
      );
      pages.splice(at, 1);
    }
  }
  return { pages, sidebar, slots: slots as DashboardSlots };
}

/** One entry of the sidebar. */
export interface NavItem {
  /** A built-in view's name, an extension page's id, or `link:<n>`. */
  key: string;
  label: string;
  icon?: IconNode | undefined;
  href: string;
  /** A built-in page. */
  view?: View;
  /** An extension page. */
  page?: ExtensionPage;
  /** Opens in a new tab. */
  external?: boolean;
  section?: string | undefined;
}

const PAGE_ID = /^[a-z0-9][a-z0-9-]*$/i;

export function pageHref(id: string): string {
  return hashHref(["x", id]);
}

/** The sidebar entry a route belongs to. */
export function routeKey(route: {
  view: string;
  page?: string | undefined;
}): string {
  return route.view === "x" ? (route.page ?? "") : route.view;
}

/**
 * The built-in sidebar with the extension's pages and links placed in it.
 * Throws for a page id that is malformed, taken by a built-in page or used
 * twice, and for an `after` that names no page. In production only what is
 * marked `production: true` stays.
 */
export function mergeNav(
  builtIn: NavItem[],
  extension: DashboardExtension | undefined,
  production: boolean,
): NavItem[] {
  if (!extension) return builtIn;
  const ids = new Set<string>();
  const added: (NavItem & Placement)[] = [];
  for (const page of extension.pages ?? []) {
    if (typeof page.id !== "string" || !PAGE_ID.test(page.id))
      throw new Error(
        `Dashboard extension: page id "${String(page.id)}" must be letters, digits and dashes.`,
      );
    if (builtIn.some((item) => item.key === page.id))
      throw new Error(
        `Dashboard extension: page id "${page.id}" is a built-in page's.`,
      );
    if (ids.has(page.id))
      throw new Error(
        `Dashboard extension: two pages have the id "${page.id}".`,
      );
    if (!page.component === !page.url)
      throw new Error(
        `Dashboard extension: page "${page.id}" needs a component or a url, not both.`,
      );
    ids.add(page.id);
    added.push({
      ...placement(page),
      key: page.id,
      label: page.label,
      icon: page.icon,
      href: pageHref(page.id),
      page,
    });
  }
  for (const [index, link] of (extension.sidebar ?? []).entries())
    added.push({
      ...placement(link),
      key: `link:${index}`,
      label: link.label,
      icon: link.icon,
      href: link.href,
      external: isExternalHref(link.href),
    });

  const nav: (NavItem & Placement)[] = [...builtIn];
  const sections: (NavItem & Placement)[] = [];
  for (const item of added) {
    if (item.after !== undefined) continue;
    if (item.section !== undefined) sections.push(item);
    else nav.push(item);
  }
  // Each section's entries together, in the order the sections first appear.
  const order = [...new Set(sections.map((item) => item.section))];
  for (const section of order)
    nav.push(...sections.filter((item) => item.section === section));
  // Placed in the order given; one `after` may name a page declared later.
  let waiting = added.filter((item) => item.after !== undefined);
  while (waiting.length) {
    const left = waiting.filter((item) => {
      const at = nav.findIndex((other) => other.key === item.after);
      if (at < 0) return true;
      nav.splice(at + 1, 0, { ...item, section: nav[at]!.section });
      return false;
    });
    if (left.length === waiting.length)
      throw new Error(
        `Dashboard extension: "${left[0]!.label}" is placed after "${left[0]!.after}", which is no page.`,
      );
    waiting = left;
  }
  return nav
    .filter((item) => !production || item.view || item.production)
    .map(({ after: _after, production: _production, ...item }) => item);
}

function placement(item: Placement): Placement {
  return {
    ...(item.after === undefined ? {} : { after: item.after }),
    ...(item.section === undefined ? {} : { section: item.section }),
    production: item.production === true,
  };
}
