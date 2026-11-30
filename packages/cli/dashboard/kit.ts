/*
 * `@brickkit/cli/dashboard`: what a project's dashboard extension imports.
 * The build makes this its own module (`kit.js`), which the page's import map
 * names, so the extension shares the dashboard's components and Effect UI
 * rather than bundling copies.
 */

export {
  defineDashboard,
  DrawerTabContext,
  PageProps,
  SidebarSlotContext,
  SlotContext,
  type DashboardExtension,
  type DashboardSlots,
  type DrawerTab,
  type ExtensionComponent,
  type ExtensionPage,
  type Placement,
  type SidebarLink,
  type SlotName,
} from "./extension-registry";
/*
 * What a project's `documentation.components` module exports: view functions
 * `(h, props, children, docs) => builder`, typed `DocsComponent`. Export them
 * by name, or as `components` (or the default export) in one object. `children`
 * is what the page put inside the element, already drawn; `docs` says where the
 * element sits (`docs.slugs`, `docs.headings`, `docs.path`). See `docs-runtime.ts`.
 */
export type {
  DocsComponent,
  DocsComponents,
  DocsContext,
} from "./docs-runtime";
export { DashboardProvider } from "./dashboard-provider";
export type { DashboardState } from "./state";
export { DashboardApi, ApiError } from "./api";
export { appFetch, appJson, createAppClient } from "./app-client";
export type { TraceSummary, TraceSpan } from "../src/dashboard-protocol";

export * from "./ui";
