/*
 * The project's own docs components: a module the server bundles from
 * `documentation.components`, loaded in the page. It is a fresh module per
 * revision, so an edit shows without a reload. The functions are held in
 * memory only (a page restored from history loads them again).
 */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ApiError, DashboardApi } from "../api";
import type { DocsComponents } from "../docs-runtime";

const isComponents = (value: unknown): value is DocsComponents =>
  typeof value === "object" &&
  value !== null &&
  Object.values(value).every((item) => typeof item === "function");

export const DocsComponentsSchema = Schema.declare(isComponents);

export class LoadDocsComponents extends Query.Service<LoadDocsComponents>()(
  "dashboard/LoadDocsComponents",
  {
    args: { revision: Schema.Number },
    success: DocsComponentsSchema,
    error: ApiError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ revision }) => api.docsComponents(revision);
    }),
  );
}
