import {
  ApiError,
  DashboardApi,
  Empty,
  PageProps,
  Panel,
  PanelTitle,
  appJson,
  defineDashboard,
} from "@brickkit/cli/dashboard";
import { Component, Query } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";

const LatestCommentsPage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      targetId: Schema.String,
      body: Schema.String,
    }),
  ),
});

/** The latest comments on pages, read from the app through the dashboard's `/app` proxy. */
class LatestComments extends Query.Service<LatestComments>()(
  "comments/LatestComments",
  { success: LatestCommentsPage, error: ApiError, staleTime: "5 seconds" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return () =>
        appJson("/api/pages/page-comment/query", LatestCommentsPage, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ limit: 20 }),
        }).pipe(Effect.provideService(DashboardApi, api));
    }),
  );
}

const CommentsPageNoDeps = Html.component({
  name: "CommentsPage",
  props: PageProps,
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: { latest: { query: LatestComments, args: () => ({}) } },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    Panel(h).children(
      PanelTitle(h, "Latest comments"),
      AsyncResult.match(h.queries.latest, {
        onInitial: () => Empty(h, "Loading comments"),
        onFailure: ({ cause }) =>
          h.p.class("p-4 text-sm text-destructive").children(String(cause)),
        onSuccess: ({ value }) =>
          h.ul
            .class("divide-y text-sm")
            .children(
              value.items.map((comment) =>
                h.li
                  .key(comment.id)
                  .class("px-4 py-2")
                  .children(
                    h.span
                      .class("text-muted-foreground")
                      .children(comment.targetId),
                    " ",
                    comment.body,
                  ),
              ),
            ),
      }),
    ),
});

const CommentsPage = CommentsPageNoDeps.pipe(
  Component.provide(LatestComments.layer),
);

export default defineDashboard({
  pages: [{ id: "comments", label: "Comments", component: CommentsPage }],
});
