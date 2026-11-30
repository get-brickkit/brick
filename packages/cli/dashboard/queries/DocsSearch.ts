/*
 * Search over the docs' titles, headings and text. A component asks with a
 * `debounce`, so the server is asked once typing pauses.
 */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ApiError, DashboardApi } from "../api";
import { DocsSearchHitCodec } from "../schema";

export class SearchDocs extends Query.Service<SearchDocs>()(
  "dashboard/SearchDocs",
  {
    args: { query: Schema.String, revision: Schema.Number },
    success: Schema.Array(DocsSearchHitCodec),
    error: ApiError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ query }) => api.docsSearch(query);
    }),
  );
}
