/*
 * The docs sidebar's tree. The revision is part of the args, so an edit to the
 * docs (a new revision) reads the tree again and the old one is left to expire.
 */
import { Query } from "@effect/ui";
import { Effect, Schema } from "effect";
import { ApiError, DashboardApi } from "../api";
import { DocsInfoCodec } from "../schema";

export class GetDocsInfo extends Query.Service<GetDocsInfo>()(
  "dashboard/GetDocsInfo",
  {
    args: { revision: Schema.Number },
    success: DocsInfoCodec,
    error: ApiError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DashboardApi;
      return () => api.docsInfo;
    }),
  );
}
