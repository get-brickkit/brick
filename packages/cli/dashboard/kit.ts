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
export { DashboardProvider } from "./dashboard-provider";
export type { DashboardState } from "./state";
export { DashboardApi, ApiError } from "./api";
export { appFetch, createAppClient } from "./app-client";
export type { TraceSummary, TraceSpan } from "../src/dashboard-protocol";

export * from "./ui";
