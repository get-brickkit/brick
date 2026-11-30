/*
 * The app root: the live-state owner, the sidebar and top bar, and the page
 * the route names. Pages are components of their own (`views/`); an
 * extension's page and slots mount here (`extension.ts`).
 */
import { Command, Component, Router, UiSchema } from "@effect/ui";
import { Html, HtmlSubscription } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import {
  Activity,
  Bell,
  Blocks,
  BookOpen,
  BookText,
  CalendarClock,
  LayoutGrid,
  Moon,
  PanelLeft,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Sun,
  SunMoon,
  TriangleAlert,
  Workflow,
} from "lucide";
import { THEME_STORAGE_KEY, type ViewName } from "../src/dashboard-protocol";
import { DashboardApi } from "./api";
import { DashboardProvider } from "./dashboard-provider";
import {
  ExtensionError,
  Slot,
  loadedExtension,
  mountExtension,
} from "./extension";
import {
  mergeNav,
  routeKey,
  type NavItem,
  type SlotContext,
} from "./extension-registry";
import { AppRoute, pathOf, viewHref, viewOf } from "./routes";
import {
  Badge,
  Button,
  Drawer,
  DrawerBackdrop,
  DrawerContent,
  Empty,
  Kbd,
  Separator,
  ToastRegion,
  Tooltip,
  icon,
  toast,
  type IconNode,
} from "./ui";
import { ApisView } from "./views/apis";
import { DocsView } from "./views/docs";
import { ErrorsView } from "./views/errors";
import { LogsView } from "./views/logs";
import { OverviewView } from "./views/overview";
import { ReloadsView } from "./views/reloads";
import { RequestsView } from "./views/requests";
import { SchedulesView } from "./views/schedules";
import { WorkflowsView } from "./views/workflows";

const builtIn = (view: ViewName, label: string, node: IconNode): NavItem => ({
  key: view,
  view,
  label,
  icon: node,
  href: viewHref(view),
});

/** The dashboard's own pages; an extension's join them (`mergeNav`). */
// A function: hrefs print under the Router base, which is set when the app mounts.
export const builtInNav = (): NavItem[] => [
  builtIn("overview", "Overview", LayoutGrid),
  builtIn("requests", "Requests", Activity),
  builtIn("logs", "Logs", ScrollText),
  builtIn("apis", "APIs", BookOpen),
  builtIn("docs", "Docs", BookText),
  builtIn("workflows", "Workflows", Workflow),
  builtIn("schedules", "Schedules", CalendarClock),
  builtIn("errors", "Errors", TriangleAlert),
  builtIn("reloads", "Reloads", RefreshCw),
];

const Theme = Schema.Literals(["light", "dark", "system"]);
type Theme = typeof Theme.Type;

const SIDEBAR_KEY = "brick-dashboard-sidebar";

/** localStorage, which a private window or blocked site data can refuse. */
const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const store = (key: string, value: string | null): void => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // The choice just is not kept.
  }
};

// shortcut: localStorage and the document class are written directly; a
// service would make the theme testable, which nothing needs yet.
const PersistTheme = Command.make(
  "PersistTheme",
  { args: { theme: Theme, systemDark: Schema.Boolean } },
  ({ theme, systemDark }) =>
    Effect.sync(() => {
      store(THEME_STORAGE_KEY, theme === "system" ? null : theme);
      document.documentElement.classList.toggle(
        "dark",
        theme === "dark" || (theme === "system" && systemDark),
      );
    }).pipe(Effect.as(Component.noop)),
);

const PersistSidebar = Command.make(
  "PersistSidebar",
  { args: { expanded: Schema.Boolean } },
  ({ expanded }) =>
    Effect.sync(() =>
      store(SIDEBAR_KEY, expanded ? "expanded" : "collapsed"),
    ).pipe(Effect.as(Component.noop)),
);

const AppNavigation = Router.navigable(AppRoute);

export const ShellMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ChangedSystemTheme: { dark: Schema.Boolean },
  ChangedDesktop: { desktop: Schema.Boolean },
  ClickedTheme: {},
  ClickedSidebar: {},
  ClickedSidebarBackdrop: {},
  ClickedSidebarLink: {},
  PressedSidebarShortcut: {},
  ClickedSearch: {},
  PressedSearchShortcut: {},
  ClickedErrors: {},
  ClickedRestart: {},
  CompletedRestart: {},
});

/** The id of the Requests view's filter, which "/" and the search button focus. */
export const REQUEST_FILTER_ID = "request-filter";

const FocusRequestFilter = Command.make("FocusRequestFilter", {}, () =>
  // The filter lives on the Requests view, which mounts after the navigation.
  Effect.sleep(0).pipe(
    Effect.andThen(
      Effect.sync(() => document.getElementById(REQUEST_FILTER_ID)?.focus()),
    ),
    Effect.as(Component.noop),
  ),
);

/** Ask the host to restart the app (the button shows only when it can). */
export class RestartApp extends Command.Service<RestartApp>()(
  "dashboard/RestartApp",
  { success: ShellMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return () =>
        api.restart.pipe(
          Effect.tap(() => Effect.sync(() => toast("Restarting the app"))),
          Effect.tapError(() =>
            Effect.sync(() => toast.error("Could not restart the app")),
          ),
          Effect.match({
            onSuccess: () => ShellMessage.CompletedRestart(),
            onFailure: () => ShellMessage.CompletedRestart(),
          }),
        );
    }),
  );
}

const ShellModel = Schema.Struct({
  route: AppRoute,
  theme: Theme,
  systemDark: Schema.Boolean,
  desktop: Schema.Boolean,
  expanded: Schema.Boolean,
  overlay: Schema.Boolean,
  /** The newest failure the Errors view has shown. */
  seenFailure: Schema.Number,
  apisOpened: Schema.Boolean,
  /** The operation the address last named: the APIs link and other views name none, and the one that was open stays. */
  apisPath: Schema.Array(Schema.String),
  workflowsOpened: Schema.Boolean,
});

const initialTheme = (): Theme => {
  const value = stored(THEME_STORAGE_KEY);
  return value === "light" || value === "dark" ? value : "system";
};

const media = (query: string) =>
  typeof matchMedia === "function" && matchMedia(query).matches;

const ShellDef = Html.component({
  name: "Shell",
  props: Schema.Struct({ route: AppRoute }),
  model: ShellModel,
  message: ShellMessage,
  reads: { dashboard: DashboardProvider },
  restore: false,
}).make({
  init: ($) => ({
    route: $.props.route,
    theme: initialTheme(),
    systemDark: media("(prefers-color-scheme: dark)"),
    desktop: media("(min-width: 768px)"),
    expanded: stored(SIDEBAR_KEY) === "expanded",
    overlay: false,
    seenFailure: 0,
    apisOpened: viewOf($.props.route) === "apis",
    apisPath: viewOf($.props.route) === "apis" ? pathOf($.props.route) : [],
    workflowsOpened: viewOf($.props.route) === "workflows",
  }),
  update: ($, message) => {
    const toggledSidebar = () =>
      $.model.desktop
        ? $.evolve({ expanded: !$.model.expanded }).run(
            PersistSidebar.make({ expanded: !$.model.expanded }),
          )
        : $.evolve({ overlay: !$.model.overlay });
    const focusedSearch = () =>
      viewOf($.model.route) === "requests"
        ? $.run(FocusRequestFilter.make({}))
        : $.run(AppNavigation.Requests.push().pipe(Command.asNoop)).run(
            FocusRequestFilter.make({}),
          );
    return ShellMessage.match(message, {
      ChangedRoute: ({ route }) =>
        $.evolve({
          route,
          apisOpened: (opened) => opened || viewOf(route) === "apis",
          apisPath: (kept) =>
            viewOf(route) === "apis" && pathOf(route).length > 0
              ? pathOf(route)
              : kept,
          workflowsOpened: (opened) => opened || viewOf(route) === "workflows",
          // Failures that arrived while the Errors view was open were seen there.
          seenFailure: (seen) =>
            viewOf(route) === "errors" || viewOf($.model.route) === "errors"
              ? ($.reads.dashboard.failures[0]?.id ?? seen)
              : seen,
        }),
      ChangedSystemTheme: ({ dark }) =>
        $.evolve({ systemDark: dark }).run(
          PersistTheme.make({ theme: $.model.theme, systemDark: dark }),
        ),
      ChangedDesktop: ({ desktop }) =>
        $.evolve({ desktop, overlay: desktop ? false : $.model.overlay }),
      ClickedTheme: () => {
        const theme: Theme =
          $.model.theme === "system"
            ? "dark"
            : $.model.theme === "dark"
              ? "light"
              : "system";
        return $.evolve({ theme }).run(
          PersistTheme.make({ theme, systemDark: $.model.systemDark }),
        );
      },
      // Wide screens keep the sidebar in the layout and remember the choice;
      // narrow ones open it as an overlay instead.
      ClickedSidebar: () => toggledSidebar(),
      PressedSidebarShortcut: () => toggledSidebar(),
      ClickedSidebarBackdrop: () => $.evolve({ overlay: false }),
      ClickedSidebarLink: () =>
        $.model.desktop ? $.model : $.evolve({ overlay: false }),
      ClickedSearch: () => focusedSearch(),
      PressedSearchShortcut: () => focusedSearch(),
      ClickedErrors: () =>
        $.run(AppNavigation.Errors.push().pipe(Command.asNoop)),
      ClickedRestart: () => $.run(RestartApp.make({})),
      CompletedRestart: () => $.model,
    });
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) =>
      ShellMessage.ChangedRoute({ route }),
    ),
    HtmlSubscription.onMediaQuery("(prefers-color-scheme: dark)", (dark) =>
      ShellMessage.ChangedSystemTheme({ dark }),
    ),
    HtmlSubscription.onMediaQuery("(min-width: 768px)", (desktop) =>
      ShellMessage.ChangedDesktop({ desktop }),
    ),
    // Cmd/Ctrl+B opens and closes the sidebar, as in shadcn's sidebar; "/" focuses the request filter.
    HtmlSubscription.shortcuts([
      { key: "b", mod: true, message: ShellMessage.PressedSidebarShortcut() },
      { key: "/", message: ShellMessage.PressedSearchShortcut() },
    ]),
  ],
  view: (h, model) => {
    const state = h.reads.dashboard;
    const route = model.route;
    const view = viewOf(route);
    const production = state.mode === "production";
    const shown = (name: string) =>
      !(state.hiddenViews as readonly string[]).includes(name);
    const loaded = loadedExtension();

    // The extension's pages and links join the sidebar; a mistake in them (a
    // duplicate id, say) drops the extension and says why.
    const visible = (items: NavItem[]) =>
      items.filter((item) => !item.view || shown(item.view));
    let nav: NavItem[];
    let extensionError = loaded.error ?? state.extension?.error;
    try {
      nav = visible(mergeNav(builtInNav(), loaded.extension, production));
    } catch (error) {
      nav = visible(builtInNav());
      extensionError = error instanceof Error ? error.message : String(error);
    }
    const context: SlotContext = {
      route: {
        view,
        path: pathOf(route),
        ...(route._tag === "Request" ? { traceId: route.params.traceId } : {}),
        ...(route._tag === "Extension" || route._tag === "ExtensionPath"
          ? { page: route.params.page }
          : {}),
      },
      theme:
        model.theme === "system"
          ? model.systemDark
            ? "dark"
            : "light"
          : model.theme,
      production,
      ...(route._tag === "Request"
        ? { selectedRequestId: route.params.traceId }
        : {}),
    };
    const current = nav.find((item) => item.key === routeKey(context.route));
    const newest = state.failures[0]?.id ?? 0;
    const hasNewErrors = view !== "errors" && newest > model.seenFailure;
    // Shown for any app that runs workflows, so the view can say how to turn the inspector on.
    const hasWorkflows =
      state.inspector ||
      (state.architecture?.schema.events?.listeners.some(
        (listener) => listener.kind === "workflow",
      ) ??
        false);
    const hasSchedules = Boolean(
      state.architecture?.schema.events?.schedules?.length,
    );
    const visibleNav = nav.filter(
      (item) =>
        (item.view !== "docs" || state.docs !== null) &&
        (item.view !== "workflows" || hasWorkflows) &&
        (item.view !== "schedules" || hasSchedules),
    );
    const sidebarVisible = model.desktop || model.overlay;
    const expanded = model.desktop ? model.expanded : true;

    // On a wide screen the sidebar is part of the layout; on a narrow one it is
    // a UI SDK drawer from the start edge (focus, Escape, outside press, backdrop).
    const navigation = h.nav
      .attr("aria-label", "Dashboard")
      .attr("data-expanded", String(expanded))
      .class(
        "flex flex-col gap-1 overflow-hidden bg-background p-2",
        model.desktop
          ? "sticky top-0 h-screen shrink-0 border-r transition-[width] duration-200"
          : "h-full w-full",
        model.desktop ? (expanded ? "w-52" : "w-12") : "",
      )
      .children(
        h.div
          .class(
            "mb-2 flex h-8 items-center gap-2 px-1.5 whitespace-nowrap [&_svg]:size-[18px] [&_svg]:shrink-0",
          )
          .children(
            icon(h, Blocks),
            expanded
              ? h.span
                  .class("font-semibold")
                  .children(production ? "Brick" : "Brick dev")
              : null,
          ),
        Slot(h, "sidebar.header", { ...context, expanded }),
        visibleNav.map((item, index, all) => {
          const showCount = item.view === "errors" && state.failures.length > 0;
          // An extension's section starts with its heading.
          const heading =
            item.section !== undefined &&
            item.section !== all[index - 1]?.section
              ? expanded
                ? h.div
                    .class(
                      "mt-3 mb-1 truncate px-2 text-xs font-medium text-muted-foreground",
                    )
                    .children(item.section)
                : Separator(h).class("my-2")
              : null;
          const link = h.a
            .attr("href", item.href)
            .attr("aria-label", item.label)
            .attr("aria-current", item.key === current?.key ? "page" : "false")
            .on("click", ShellMessage.ClickedSidebarLink())
            .class(
              "relative flex h-8 items-center gap-2 rounded-lg text-sm font-medium whitespace-nowrap text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=page]:bg-muted aria-[current=page]:text-foreground aria-[current=page]:[&_svg]:text-ring [&_svg]:size-4 [&_svg]:shrink-0",
              expanded ? "px-2" : "w-8 justify-center",
            )
            .children(
              item.icon ? icon(h, item.icon) : null,
              expanded
                ? h.span.class("flex-1 truncate").children(item.label)
                : null,
              expanded && showCount
                ? Badge(h, hasNewErrors ? "destructive" : "outline").children(
                    String(state.failures.length),
                  )
                : null,
              !expanded && item.view === "errors" && hasNewErrors
                ? h.span.class(
                    "absolute top-1.5 right-1.5 size-1.5 rounded-full bg-destructive",
                  )
                : null,
            );
          const external = item.external
            ? link.attr("target", "_blank").attr("rel", "noreferrer")
            : link;
          // On the collapsed rail only the icon shows: the tooltip names it.
          return h.div
            .key(item.key)
            .children(
              heading,
              expanded
                ? external
                : Tooltip(h, item.label, external, { side: "right" }),
            );
        }),
        h.div
          .class("mt-auto")
          .children(Slot(h, "sidebar.footer", { ...context, expanded })),
        // The rail: click the sidebar's edge to open or close it.
        model.desktop
          ? h.button
              .attr("type", "button")
              .attr("aria-label", "Toggle sidebar")
              .attr("tabindex", "-1")
              .attr("title", "Toggle sidebar")
              .on("click", ShellMessage.ClickedSidebar())
              .class(
                "absolute inset-y-0 right-0 z-10 w-2 after:absolute after:inset-y-0 after:right-0 after:w-px after:transition-colors hover:after:bg-ring",
                expanded ? "cursor-w-resize" : "cursor-e-resize",
              )
          : null,
      );
    const sidebar = model.desktop
      ? navigation
      : Drawer(h)
          .key("sidebar-drawer")
          .attr("side", "start")
          .prop("open", model.overlay)
          .on("openchange", ({ value }) =>
            value ? undefined : ShellMessage.ClickedSidebarBackdrop(),
          )
          .children(
            DrawerBackdrop(h),
            DrawerContent(h).class("w-52 shadow-xl").children(navigation),
          );

    const themeIcon =
      model.theme === "light" ? Sun : model.theme === "dark" ? Moon : SunMoon;
    const topbar = h.header
      .class(
        "sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between gap-2 border-b bg-background/95 px-6 backdrop-blur-sm max-sm:px-4",
      )
      .children(
        h.div.class("flex items-center gap-2").children(
          Tooltip(
            h,
            "Toggle sidebar (⌘B)",
            Button(h, { variant: "ghost", size: "icon" })
              .attr("aria-label", "Toggle sidebar")
              .attr(
                "aria-expanded",
                sidebarVisible && expanded ? "true" : "false",
              )
              .on("click", ShellMessage.ClickedSidebar())
              .children(icon(h, PanelLeft)),
            { side: "bottom" },
          ),
          Separator(h, "vertical").class("mr-1 h-4 self-center"),
          h.div
            .class(
              "flex items-center gap-2 font-medium [&_svg]:size-3.5 [&_svg]:text-muted-foreground",
            )
            .children(
              current?.icon ? icon(h, current.icon) : null,
              h.span(current?.label ?? ""),
            ),
          Slot(h, "topbar.start", context),
        ),
        h.div.class("flex items-center gap-2").children(
          Slot(h, "topbar.end", context),
          production ? Badge(h, "outline").children("Production") : null,
          h.span
            .attr("role", "status")
            .class(
              "mr-1 inline-flex items-center gap-1.5 text-xs text-muted-foreground",
            )
            .children(
              h.i.class(
                "size-1.5 rounded-full",
                state.connected
                  ? "animate-pulse bg-positive"
                  : "bg-destructive",
              ),
              h.span
                .class("max-sm:hidden")
                .children(state.connected ? "Live" : "Reconnecting"),
            ),
          Button(h, { variant: "outline" })
            .class("gap-3 pr-1 pl-2")
            .attr("aria-label", "Search requests")
            .on("click", ShellMessage.ClickedSearch())
            .children(
              icon(h, Search),
              Kbd(h).class("max-sm:hidden").children("/"),
            ),
          Button(h, { variant: "outline", size: "icon" })
            .class("relative")
            .attr("aria-label", "Open errors")
            .on("click", ShellMessage.ClickedErrors())
            .children(
              icon(h, Bell),
              hasNewErrors
                ? h.span.class(
                    "absolute top-1.5 right-1.5 size-1.5 rounded-full bg-destructive",
                  )
                : null,
            ),
          Tooltip(
            h,
            `Theme: ${model.theme}`,
            Button(h, { variant: "outline", size: "icon" })
              .attr("aria-label", `Theme: ${model.theme}`)
              .on("click", ShellMessage.ClickedTheme())
              .children(icon(h, themeIcon)),
            { side: "bottom" },
          ),
          state.canRestart
            ? Button(h, { variant: "outline" })
                .on("click", ShellMessage.ClickedRestart())
                .children(icon(h, RotateCw), "Restart app")
            : null,
        ),
      );

    // The page the route names.
    const extensionPage =
      route._tag === "Extension" || route._tag === "ExtensionPath"
        ? current?.page
        : undefined;
    const fills =
      view === "apis" ||
      view === "docs" ||
      view === "workflows" ||
      extensionPage?.url;
    const traceId = route._tag === "Request" ? route.params.traceId : undefined;
    const main = h.main
      .class("flex flex-col gap-4", fills ? "p-0" : "p-6 max-sm:p-4")
      .children(
        extensionError ? ExtensionError(h, "loading", extensionError) : null,
        view === "x"
          ? extensionPage
            ? extensionPage.url
              ? h.iframe
                  .key(extensionPage.id)
                  .attr("src", extensionPage.url)
                  .attr("title", extensionPage.label)
                  .class("h-[calc(100vh-3.5rem)] w-full border-0")
              : mountExtension(
                  h,
                  `page ${extensionPage.id}`,
                  extensionPage.component,
                  `page-${extensionPage.id}`,
                  { ...context, path: context.route.path },
                )
            : Empty(
                h,
                `No page named "${(route as { params: { page?: string } }).params.page ?? ""}"`,
                "The dashboard extension does not have it, or it is not shown here.",
              )
          : null,
        view === "requests" && shown("requests")
          ? RequestsView(h, {
              key: "requests",
              props: {
                theme: context.theme,
                ...(traceId === undefined ? {} : { traceId }),
              },
            })
          : null,
        view === "overview"
          ? OverviewView(h, { key: "overview", props: { context } })
          : null,
        model.apisOpened && shown("apis")
          ? ApisView(h, {
              key: "apis",
              props: { path: model.apisPath, hidden: view !== "apis" },
            })
          : null,
        model.workflowsOpened && shown("workflows")
          ? WorkflowsView(h, {
              key: "workflows",
              props: { hidden: view !== "workflows" },
            })
          : null,
        view === "schedules" && shown("schedules")
          ? SchedulesView(h, { key: "schedules", props: {} })
          : null,
        view === "docs" && shown("docs")
          ? DocsView(h, {
              key: "docs",
              props: { path: pathOf(route) },
            })
          : null,
        view === "logs" ? LogsView(h, { key: "logs", props: {} }) : null,
        view === "errors" ? ErrorsView(h, { key: "errors", props: {} }) : null,
        view === "reloads"
          ? ReloadsView(h, { key: "reloads", props: {} })
          : null,
      );

    const content = h.div.class("flex min-h-screen").children(
      sidebar,
      h.div.class("flex min-w-0 flex-1 flex-col").children(topbar, main),
      // Where `toast(...)` appears, for the shell and for extensions.
      ToastRegion(h).attr("side", "bottom").attr("align", "end"),
    );
    return content;
  },
});

/** The shell with the command it runs provided. */
export const Shell = ShellDef.pipe(Component.provide(RestartApp.layer));
