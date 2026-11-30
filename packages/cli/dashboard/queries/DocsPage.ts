/*
 * One compiled docs page, by its slugs. The revision is part of the args, so
 * an edit to the docs reads the page again. A page that does not exist is an
 * `ApiError` with status 404.
 */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ApiError, DashboardApi, DocsPageResponse } from "../api";

export class GetDocsPage extends Query.Service<GetDocsPage>()(
  "dashboard/GetDocsPage",
  {
    args: { slugs: Schema.Array(Schema.String), revision: Schema.Number },
    success: DocsPageResponse,
    error: ApiError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return ({ slugs }) => api.docsPage(slugs);
    }),
  );
}
