# Brick dev dashboard (UI)

The [Effect UI](https://ui.effect.website) app that `brick dev` and the Vite
plugin serve. The source lives here and builds into `../dashboard-dist`, which
git ignores and the package ships.

```sh
bun run --filter @brickkit/cli build   # bundles this app, then the CLI
```

The server reads `dashboard-dist` from disk on every request, so after a rebuild
a browser reload shows the new UI without restarting `brick dev`.

## Effect UI

`@effect/ui` and `@effect/ui-kit` are not on npm. `packages/cli/package.json`
pins one `pkg.pr.new` snapshot of `Effect-TS/ui` (the full commit SHA in the
URL), as a **build-time devDependency**: the dashboard ships built, so apps
never install it. They need `effect` ^4.1.6; the repo is on 4.1.7. To move to a
newer snapshot, change both URLs together (they must be the same SHA), run
`bun install`, and `bun run check`. The library's guide is
`node_modules/@effect/ui/AGENTS.md`. This folder compiles with `strict` and
`exactOptionalPropertyTypes`, which Effect UI requires.

How the page is put together:

- Every screen is a component (`Html.component({ props, model, message }).make({
  init, update, view })`): a Model, Messages that say what happened, a pure
  `update`, and a `view` of `h`. Side effects are Commands, Subscriptions and
  Queries the runtime runs.
- **Data layer.** The protocol is decoded with Effect Schema (`schema.ts`, one
  Schema per interface of `../src/dashboard-protocol.ts`, checked against it at
  compile time). `events.ts` turns `/api/events` into a `Stream` of decoded
  events; `dashboard-provider.ts` owns the live state (`reduce` in `state.ts`)
  and shares it with every component below it (`reads: { dashboard:
  DashboardProvider }`). All other I/O is the `DashboardApi` service
  (`api.ts`), so Queries (`queries/`) and Commands capture it and tests swap
  it.
- **Routing.** The address is the URL fragment (`#/requests/<traceId>`):
  `routes.ts` is the route table, `main.ts` mounts it with
  `BrowserRouter.layerHash`. Build links with `AppRoute.<Name>.href(...)`
  inside `view`, never at module load (the router's base is set at mount).

## Layout

- `../src/dashboard-protocol.ts`: what the server and this page agree on: the
  route table (`ROUTES`, which the server dispatches from and this page builds
  URLs from), the CSRF header, server-sent event names and the data types.
  `../src/dashboard-query.ts`: the request log's rules (outcome, filters,
  counts, volume, summary, CSV), which this page runs over live requests and the
  server's SQL matches (a parity test in `../test/dev-history.test.ts`).
  Neither imports server code.
- `main.ts`, `root.ts`, `app.ts`: entry, the root (the live-state owner inside
  the extensions' roots) and the shell: sidebar, top bar, theme, shortcuts, and
  the page the route names.
- `schema.ts`, `events.ts`, `api.ts`, `dashboard-provider.ts`, `state.ts`,
  `routes.ts`: the data layer and routing above.
- `queries/`: `Query.Service`s over `DashboardApi` (history, docs, OpenAPI,
  schedules).
- `views/`: Requests, Overview, APIs, Docs, Workflows (a frame around the
  inspector the dev server proxies at `/workflows`), Logs, Errors, Reloads,
  Schedules.
- `components/`: parts of the views (`request-log`, `request-drawer`,
  `waterfall`, `facet-panel`, `timeline-strip`, `time-range-picker`,
  `service-graph`, `log-row`, the API reference's `api-*`, and `docs/`).
- `ui.ts`, `icons.ts`: the design system's view helpers (`Badge`, `Panel`,
  `Table`, `Metric`, ...) and `icon(h, lucideNode)`; `ui.ts` re-exports `sdk.ts`.
- `sdk.ts`, `sdk-elements.ts`, `sdk-register.ts`: the base components on UI SDK's
  web components (see Base components).
- `markdown.ts`: OpenAPI descriptions as views (`marked` lexes, the tokens
  become `h` elements; no HTML string is inserted).
- `format.ts`, `graph.ts`, `filters.ts`, `history.ts`, `logs.ts`,
  `time-range.ts`, `request-report.ts`, `schedules.ts`, `api-operations.ts`,
  `docs-runtime.ts`, `docs-link.ts`, `docs-tree.ts`: pure modules with tests in
  `../test/dashboard-*.test.ts`.
- `kit.ts`: `@brickkit/cli/dashboard`, what a project's dashboard extension
  imports (`defineDashboard`, `DashboardProvider`, `DashboardApi`, `appFetch`,
  `appJson`, `createAppClient`, the view helpers, `DocsComponent`). It is a
  second entry of the Vite build (`kit.js`); its types are `dist/dashboard.d.ts`
  (`tsdown.dashboard.config.ts`, with `effect` and `@effect/ui` left as imports).
- `extension-registry.ts`: the extension's types and Schemas (`PageProps`,
  `SlotContext`, ...), `mergeExtensions` and `mergeNav`, which place its pages
  (`#/x/<id>`) and links in the sidebar and refuse duplicate, built-in or
  malformed ids (`../test/dashboard-extension.test.ts`).
- `extension.ts`: loading the extension (the shell's `brick-extension` meta
  names it; with plugins it lists parts, loaded apart and merged) before the
  first render, and mounting its components behind a failure fallback.

## Shared modules

An extension (and the docs components) imports `effect`, `@effect/ui`,
`@effect/ui-kit`, `@ui-sdk/web` and `@ui-sdk/core` by name. The page must hand it
the dashboard's own copy, or the two would not share services, the router or the
live state, and a second copy of a UI SDK entry would define its custom elements
again (`customElements.define` throws for a name that is taken). So the build
makes every public module of those packages an entry of its own
(`effect--_schema.js`, `ui-sdk--web--dialog.js`, `scripts/shared-modules.ts`) and
lists them in `dashboard-dist/modules.json`; the shell's import map
(`src/dev-dashboard-shell.ts`) points each specifier at its file, and the
extension bundler (`bundleComponents`) leaves them external. For UI SDK that is
every entry of its `exports` map except the manifest, the stylesheet and the test
helpers (`test/dashboard-sdk.test.ts`).

## Base components

The base components are [UI SDK](https://ui-sdk.dev)'s web components
(`@ui-sdk/web`, with `@ui-sdk/core`, both build-time devDependencies of
`@brickkit/cli`: the dashboard ships built), used from Effect UI as custom
elements.

- `sdk-elements.ts`: each tag bound with `Html.customElement` (its properties and
  events as Schemas), as functions of `h`: `UiSelect(h).prop("value", v).on(
  "valuechange", ({ value }) => ...)`. It registers nothing, so a scene test can
  import it. Every change event's `detail` has `value`, `reason`, `source` and
  `event`; only `value` is declared. A property written from the view fires no
  event (UI SDK's rule), so a Model that renders a value back never hears itself.
- `sdk-register.ts`: imports the entries (`@ui-sdk/web/button`, ...) that define
  the elements. `main.ts` imports it; the elements exist once per page.
- `sdk.ts`: the styled parts and components: `Button` (`ui-button` around a
  native `button`), `Input`, `Textarea`, `Select` (items as data), `Tabs` parts,
  `Popover`, `Tooltip`, `Dialog`, `Drawer`, `Menu`, `Switch`, `Checkbox`,
  `Toggle`/`ToggleGroup`, `SegmentedControl`, `ScrollArea`, `ToastRegion` and
  `toast`. They keep the shadcn (`base-nova`) class strings, styled through the
  elements' `data-*` state (`data-checked:`, `data-open:`, `data-selected:`;
  a tab's state is on its button, as `aria-selected:`) and the dashboard's tokens; the optional
  `@ui-sdk/core/web.css` is not used. `styles.css` declares `@layer ui-sdk;`
  first, so the few rules UI SDK injects lose to ours, and holds the toast stack.
  `@brickkit/cli/dashboard` re-exports it all for extensions.

Where each is used: `Button` and `Input` everywhere; `Select` for Try it's server,
content type and code language; `Tabs` for the docs tabs and the request drawer's
tabs; `Popover` for the custom time range; `SegmentedControl` for the ranges and
sort orders; `ToggleGroup` for the log levels; `Checkbox` for the filter panel;
`Drawer` for the sidebar on a narrow screen; `Tooltip` for the icon buttons and
the collapsed rail; `ScrollArea` for the API and docs sidebars and the request
drawer; `toast` for Restart app; `ui-waterfall` for the trace waterfall
(`components/waterfall.ts`: spans nested into UI SDK's items, the dashboard's
bars and colors as the row's parts). Not used by a built-in screen, but exported
for extensions: `Dialog`, `Menu`, `Switch`, `Textarea`'s siblings, `Toggle` alone.
The request drawer itself stays an `aside`: it is a column of the layout at wide
widths, not a modal sheet, so a `ui-drawer` would change what it is.

## Design system

Follows the landing page's design system (brickkit.dev, `www/src/styles/app.css`).
Token values live in `theme.css` for both themes; keep them in step with the
site's `:root` and `.dark`.

- **Look:** warm paper and ink: `#f5f5f3` page, `#fafaf8` cards, `#eeedea` muted
  surfaces, `#d9d9d3` borders (dark: `#161615`, `#1b1b19`, `#22221f`,
  `#373730`). The terracotta brand color is `--ring`: focus rings, text
  selection, and the current page's icon in the sidebar. Otherwise color is
  kept for status: green for good trends, red for failures and negative trends.
- **Type:** Geist and Geist Mono. 12px metadata, 14px body and navigation,
  24px metric values and page headings.
- **Shape:** cards and tables are square with a 1px border, on the card color,
  and no shadow. Controls use `--radius` (6px), with the site's radius scale.
- **Layout:** a 48px icon rail that opens to show labels (the top bar button
  or ⌘B/Ctrl+B; it overlays the page on narrow screens), a 56px top bar, 24px
  page padding, and 16px gaps between cards.
- **Cards:** a small icon and label, a large value, a trend line, and a block
  sparkline on the right (`SparkBars`).
- **Charts:** stacked rectangular blocks (`block-bars` in `styles.css`) over
  dashed gridlines, in grayscale with red for server errors.
- **Span colors:** request blue, action violet, service call amber, SQL teal,
  other gray (`--span-*` in `theme.css`), used by the waterfall, its legend,
  and the service graph's edges. Red and green stay reserved for status.
- **Service graph:** boxed nodes on a dotted canvas, left to right: clients,
  services, then databases. A node shows its name, what it holds (a service's
  actions and tools, a database's engine and tables), and live calls and
  average duration. Hover a node to follow its calls. The canvas shrinks to
  fit, down to 60%, then scrolls.
- **Logs:** `ctx.logger` in `@brickkit/core` (`src/logger.ts`) records a line as a
  `log` event on the active span when `installTracing` has switched capture on
  (a `Symbol.for("brickkit.logs.capture")` flag on `globalThis`, shared by name
  because the app and the dev server may hold separate copies of core), and
  prints otherwise. `installTracing` also wraps `console.log/info/warn/error/debug`
  (`captureConsole` in `src/dev-telemetry.ts`), which hands each call to core's
  `recordActive` (published as `Symbol.for("brickkit.logs.record")`) and prints
  only when no span took it; it runs under `brick dev` and under `brick start`
  with a `dashboard` option, and nowhere else. Events
  already reach the store with their span, and with stored history, so nothing
  else carries them. `logs.ts` reads them out and holds the search: a small
  query language (`parseLogQuery`: words, `"phrases"`, `-negation`, and
  `level:`/`route:`/`action:`/`method:`/`trace:`) with match marking. The view
  (`views/logs.ts`) lists them newest first, 150 rows at a time, with level
  counts, a since selector, and a pause that freezes the list; the request
  drawer lists one request's. A span keeps 100 lines (OpenTelemetry's 128 events
  include exceptions) and counts the rest in `brick.logs.dropped`.
- **Production mode:** the same app, served by `startDevDashboard` with
  `mode: "production"` for `brick start` (`src/production-dashboard.ts`, from the
  app's `dashboard` option). The server then answers only the routes
  marked `production` in `ROUTES` (`src/dashboard-protocol.ts`: the shell and
  assets, `/api/state`, `/api/events`, `/api/history*`), adds security headers,
  and puts `mode` and `hiddenViews` in the snapshot. The page then hides the
  views whose routes production lacks (APIs, Docs) and the restart button, and
  shows a Production badge. Workflows and Schedules are hidden too unless the
  app sets `dashboard.inspector`: their routes are marked `"inspector"`, the
  production dashboard then starts the inspector itself (`src/dev-inspector.ts`),
  and only an identity with a `user` may change anything through them. `src/dashboard-access.ts` checks each request against `auth` (tokens
  compared in constant time, and the app's `authorize` with a five-second limit)
  before anything but `/_health`. Spans reach the store in-process, with no
  worker or ingest endpoint.
- **MCP endpoint:** `/mcp` (`ROUTES.mcp`, `src/dashboard-mcp.ts`) is a read-only
  view of the same data for coding agents, a stateless `createMcpHandler` over
  read-only tools for every view, each in `src/dashboard-mcp*.ts`: the request
  tools call the history store, or the in-memory store when history is off,
  with the rules in `dashboard-query.ts` (`search_logs` runs the same search in
  SQL over the stored spans and in memory, and a test keeps them in step); the
  schedule and run tools read the workflow inspector with its read-only mark;
  `get_openapi`, `list_docs` and `read_doc` are dev only. A tool is listed only
  while its data exists (`BuiltInTool.available`). It is served by
  `brick dev` and the Vite plugin; production serves it only with
  `dashboard.mcp` (route marked `"mcp"`). It goes through the same access check
  as every route, refuses a request with another `Origin`, and the built-in
  tools never write, whoever the identity is. A trace answer is cut to about
  50 KB. The app's tools marked `dashboard: true` are listed beside them: the
  dashboard asks the app for them at `DASHBOARD_MCP_ROUTE` (`@brickkit/core`,
  answered only for a signed request) and calls them with the identity it signs,
  as `/app` does. A tool without `readOnlyHint: true` is a write tool: listed
  with `destructiveHint`, and only to an identity that `mayChange` allows (in
  production one with a `user`, the check the inspector uses; in dev anyone).
- **Request log:** laid out like a hosting dashboard's logs. Four cards (requests,
  error rate, median, slowest 5%) follow the range and filters. A timeline strip
  across the top (drag to zoom), a Custom picker beside the ranges (from and to,
  to the second; it sets the same window a drag does, and looks in history
  whatever range is picked), filters on the left with a count beside each
  value, a dense table in the middle, and the selected request in a drawer on
  the right (an overlay on narrow screens; Esc closes it). Live and stored
  requests share it; the time range chooses between them.
- **API reference:** our own renderer of the app's OpenAPI documents from
  `/api/openapi` (Fumadocs OpenAPI is React-only). `api-operations.ts` lists the
  operations by tag for the sidebar (`components/api-reference.ts`), and the open
  one is in the address, `#/apis/<document>/<method>/<path>`. The detail shows
  parameters, request and response schemas with `$ref`s resolved, and their
  descriptions as markdown (`markdown.ts`) (`components/api-detail.ts`,
  `api-schema.ts`). The view stays mounted once opened, with its scroll position
  kept. Try it (`components/api-playground.ts`) sends through the server's
  `/api/proxy?url=…`, which forwards only to the app. Its request is shown as code
  in JavaScript, cURL, Python, Go, Java, C# and Rust (`api-codegen.ts`, ported from
  the Fumadocs generators the reference used before), from the same
  `buildRequest` the Send button runs (`api-samples.ts`). What was typed is kept per
  operation, and the chosen language for all (`api-drafts.ts`): in localStorage
  under the old `brick-dashboard-openapi-` prefix, with a memory copy for when
  storage is refused, so it survives switching operations and reloads. Each
  response is followed by the app's trace of it (`components/api-trace.ts`, matched
  by the response's `x-trace-id`), with its spans as the same waterfall as the
  request drawer's.
- **Docs:** the app's `documentation` folder, from `src/dev-docs.ts`. The server
  builds the page tree with fumadocs-core, compiles each page's MDX to a function
  body with Shiki highlighting, and watches the folder. The dashboard runs the
  body with `new Function` against a tiny element-tree runtime
  (`docs-runtime.ts`) and draws the tree with Effect UI view functions: HTML tags
  by name, and components from a registry (`components/docs/docs-components.ts`:
  Callout, Cards, Tabs, Steps, ... mapped onto the dashboard's tokens) plus the
  project's own, `DocsComponent`s `(h, props, children, docs) => builder` bundled
  by the server (Bun.build under Bun, Vite under Node) with Effect, Effect UI and
  the kit left external. Docs links are routes; a heading's anchor travels as the
  end of the last segment (`#/docs/guide/setup%23install`, `docs-link.ts`),
  because the hash router drops a second `#`. The root `.gitignore` has `docs/`,
  so a folder of this name needs an exception there.
- **Extensions:** `src/dashboard-extension.ts` bundles a project's module
  (`bundleComponents`, the same as the docs components, with the import map's
  modules external) and compiles its Tailwind classes, utilities only, against
  `theme.css` (copied into `dashboard-dist`), with the project's `tailwindcss`.
  An extension is Effect UI components: pages, slots, the root (a component with
  a `children` slot), drawer tabs. They read the live state with `reads: {
  dashboard: DashboardProvider }` and call the app through `DashboardApi`. The
  dashboard server keeps the bundle in memory and serves it as
  `/assets/extension.js` and `.css`; in dev it rebuilds as the module's folder
  changes and sends an `extension` event, and the page reloads when the
  revision differs from the one it was served. `dashboard.theme` becomes
  `/assets/brick-theme.css`, token values on `:root:not(.dark)` and
  `:root.dark` (checked against `THEME_TOKENS`, which a test keeps equal to
  `theme.css`); the Workflows view adds it to the inspector's frame. Fonts are
  a plain `@theme` block in `theme.css`, not inline, so they stay variables the
  theme can set. The production dashboard shows only pages marked
  `production: true`.
- **Controls:** outline buttons, compact segmented toggles, and a `kbd` hint on
  the search button. Hover states stay quiet. The class strings are shadcn's
  (`base-nova`), kept in `sdk.ts`; behaviour (popovers, selects, tabs, toggle
  groups, tooltips) comes from UI SDK's web components.
